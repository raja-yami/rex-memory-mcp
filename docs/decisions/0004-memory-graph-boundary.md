# ADR 0004: Batas Memory Graph, Rex tidak menjadi Code Graph
Status: proposed (menunggu tinjauan User)
Date: 2026-12-31
Basis: Graphify v0.9.139 (cabang `v8`) dibandingkan dengan Rex v0.2.0 (commit `e89f2fc`)
## Context
Rex Memory MCP menyimpan memori proyek bagi agen coding: keputusan desain, konvensi, perbaikan bug,
dan rencana kerja. Alat graf kode seperti Graphify memetakan struktur kode dari AST (fungsi, kelas,
hubungan `imports` dan `calls`). Keduanya berbeda, dan Rex tidak perlu menjadi yang kedua untuk
berguna.

Graphify membangun graf kode dengan AST tree-sitter lokal. Setiap edge ditandai `EXTRACTED`,
`INFERRED`, atau `AMBIGUOUS`, dan edge hanya digambar bila sebuah nama ter-resolve ke tepat satu
deklarasi (docs.graphify.com, halaman Edges and provenance dan How code dependencies are found).
Paket intinya membawa 26 paket tree-sitter (metadata PyPI `graphifyy`). Produk memorinya yang
hosted (fakta berjangkar pada entitas kode, penanda "kode berubah setelah disimpan") butuh akun dan
server, sehingga bukan pola yang dapat dipakai Rex secara lokal.

Kondisi kode Rex pada `e89f2fc`:

1. **Tautan tanpa label asal.** Field eksplisit dari agen (`src/core/code-extractor.ts:45-55`) dan
   hasil regex (`:57-94`) masuk ke himpunan yang sama, lalu ditulis identik
   (`src/storage/sqlite/sqlite-adapter.ts:387-402`). `memory_entities.relation_type` bernilai
   `MODIFIES_FILE` untuk setiap file yang hanya disebut, dan `MENTIONS_SYMBOL` untuk simbol, kode
   galat, dan topik sekaligus (`:389,393,397,401`).
2. **Ekstraktor simbol berisik.** `CAMEL_OR_PASCAL_REGEX` (`code-extractor.ts:14-15`) hanya punya
   delapan kata henti (`:20-29`) dan batas 25 simbol (`:74,82,91`). Pada tiga kalimat uji (bukan
   data nyata), `LangChain`, `DevOps`, dan `WebSocket` tercatat sebagai simbol, sedangkan `OpenAI`
   dan `CircleCI` terlewat.
3. **Tautan file tidak pernah diperiksa.** `normalizeRelativeFilePath` murni leksikal
   (`src/core/repo-resolver.ts:229-243`). Tidak ada pemeriksaan keberadaan berkas pada tautan memori
   di seluruh `src/`. Memori yang merujuk file yang dihapus atau dipindahkan tetap aktif dan tetap
   mendapat dorongan skor. Pemakaian `fs` di resolver hanya untuk akar proyek dan remote git
   (`:259-326`). Tidak ada `child_process` di `src/`.
4. **`memory_edges` hanya-tulis.** Satu-satunya SQL pada tabel itu adalah `INSERT`
   (`sqlite-adapter.ts:1290`), dipanggil untuk `SUPERSEDES` (`:412,690`) dan `CONFLICTS_WITH`
   (`:422`). Tipe `MODIFIES_FILE`, `MENTIONS_SYMBOL`, dan `CONSOLIDATED_FROM` ada di CHECK
   (`src/storage/sqlite/schema.ts:117`) tetapi tidak pernah dimasukkan ke tabel ini, dan
   `src/pipeline/stage6-retrieve.ts` tidak merujuknya.
5. **Ekspansi graf satu langkah dari sisi kueri.** `stage6-retrieve.ts:92-103` memanggil
   `findMemoriesByEntities` (`sqlite-adapter.ts:591-626`: maksimal 40 nama, `LIMIT 50`, urut
   `updated_at DESC`). Bonusnya datar +0,08 (`stage6-retrieve.ts:194`).
6. **Huruf kecil pada entitas.** Nama entitas file, simbol, kode galat, dan topik dijadikan huruf
   kecil saat ditulis (`sqlite-adapter.ts:388,392,396,400`) dan saat dicari (`:598-603`). Id entitas
   adalah hash dari nama berhuruf kecil itu (`:1248-1271`).
7. **`validity_score` statis.** Ditetapkan sekali dari otoritas
   (`src/pipeline/stage2-classify.ts:15,34`) dan hanya dibaca (`stage6-retrieve.ts:211`).

Tanpa batas desain yang jelas, upaya mengambil inspirasi dari graf kode berisiko menyeret Rex ke
parser AST berat dan dependensi eksternal, sementara fungsi memori intinya belum matang.
## Decision
Rex memposisikan diri sebagai **Memory Graph**, bukan **Code Graph**. Ini bukan sekadar menolak
meniru Graphify. Seluruh rekayasa difokuskan pada kekuatan fungsi memorinya sendiri: akurasi
recall, kejelasan asal bukti, kesehatan tautan, penghindaran memori basi, dan kemudahan pemakaian
bagi agen coding.

**Arah**
1. **Fungsi inti harus bekerja dan terukur.** Prioritas ada pada recall, provenance, kesehatan
   tautan, dan pembersihan memori basi, bukan perluasan ke analisis struktur kode.
2. **Sumber kebenaran struktur kode tetap kode asli dan alat graf kode.** Rex tidak membuat node
   fungsi atau kelas, tidak membuat edge `calls` atau `imports`, dan tidak menambah parser AST berat
   (seperti tree-sitter), algoritma komunitas berat (Leiden atau Louvain), atau ingest multimodal.
3. **Bentuk graf Rex adalah tautan berprovenance dan relasi antar-memori.** Tautan ke entitas
   `file`, `symbol`, `error_code`, dan `topic` adalah penunjuk yang boleh basi, dan asalnya wajib
   dibedakan: `explicit` (dari agen), `extracted` (regex ketat), atau `heuristic`. Perubahan bobot
   skor dan migrasi skema untuk provenance (v3 ke v4) menunggu bukti dari benchmark `bench/` yang
   akan dibuat, serta cadangan sebelum migrasi.

**Keputusan konkret**
4. **Deteksi tautan file basi (`check_links`).** Tersedia di dua tempat: parameter opt-in
   `check_links` pada `memory_status` (nonaktif bawaan, sehingga jalur baca-saja tetap cepat dan
   keluaran normal tidak berubah), dan bagian ringkasan pada CLI `--report` (`MEMORY_REPORT.md`).
   Pemeriksaan memakai `fs.lstatSync` di bawah `canonicalRoot`, tanpa mengikuti symlink, dengan
   jalur yang di-resolve wajib tetap di bawah root. Hasilnya petunjuk. Rex tidak menghapus atau
   mengarsipkan memori secara otomatis.
5. **Ekspor Markdown.** Format utama adalah **satu berkas ringkas** yang nyaman dibaca manusia dan
   agen, berdampingan dengan JSONL. Satu berkas per memori dicatat sebagai alternatif masa depan
   bila dibutuhkan.
6. **Tanpa `child_process` git sampai v1.0.** Pemeriksaan tautan dan diagnostik murni berbasis `fs`
   dan SQLite lokal. Bila pengguna butuh penanda commit, cukup lewat konvensi tag atau teks ringan.
7. **Normalisasi huruf kecil entitas dipertahankan sementara.** Itu menjaga id entitas lama tidak
   berubah dan kompatibilitas tetap terjaga. `check_links` wajib membaca `file_paths_json` yang
   berhuruf asli, bukan nama entitas. Evaluasi normalisasi yang peka huruf (Linux dan macOS)
   dilakukan bersamaan dengan rencana migrasi skema v3 ke v4, setelah ada bukti dari benchmark.
8. **Traversal di jalur `memory_retrieve` dibatasi maksimal 2 hop** (`WITH RECURSIVE`), dengan
   fan-out berbatas dan penekanan entitas hub. Ia hanya diaktifkan bila terbukti menaikkan
   recall@5 atau MRR di `bench/` tanpa regresi latensi atau ukuran hasil.
9. **Laporan diagnostik (`--report`) bersifat lokal, baca-saja, deterministik, dan tanpa LLM.**
   Isinya dibangun dari agregasi SQLite lokal lewat jalur baca-saja (ADR 0002), tanpa menulis ke
   disk. Pengguna yang ingin menyimpannya mengalihkan keluaran sendiri.
10. **Interoperabilitas tanpa ketergantungan runtime.** Kerja berdampingan dengan alat graf kode
    lewat panduan aturan agen (`docs/agents/`, belum ada) dan berkas ekspor. Pembacaan artefak graf
    eksternal (misalnya `graphify-out/graph.json`) ditunda sampai pasca-1.0. Bila dikerjakan, ia
    opt-in, berbatas ukuran, hanya di dalam root yang lolos `REX_ALLOWED_ROOTS`, dan diperlakukan
    sebagai data tidak tepercaya.
11. **Batas runtime dan keamanan tetap berlaku.** Tidak ada fitur yang membutuhkan jaringan, server
    multi-pengguna, LLM lokal, atau API eksternal. Batas `docs/TRUST-MODEL.md`, ADR 0002 (baca-saja),
    dan ADR 0003 dipatuhi, dan setiap opsi baru nonaktif secara bawaan.
## Alternatives considered
- **Menambah parser AST (tree-sitter) di Rex.** Ditolak. Ia membawa banyak dependensi native dan
  menjawab pertanyaan yang bukan tugas Rex.
- **Membaca `graph.json` sekarang.** Ditunda. Berkasnya bisa besar (bertentangan dengan low-RAM),
  fieldnya bervariasi antar rilis, dan isinya masuk ke konteks agen sebagai data luar.
- **Memperbaiki ekstraktor di tempat tanpa provenance.** Ditolak untuk sekarang. Tanpa label asal,
  perubahan regex tidak bisa dibuktikan memperbaiki recall dan tidak bisa dipisahkan dari tautan
  eksplisit milik agen.
## Consequences
- Rex tidak memikul beban build dan runtime parser lintas bahasa, dan tetap ringan di
  Windows, Linux, dan macOS dengan Node 22, 24, dan 26.
- Setiap usaha rekayasa langsung menaikkan kualitas memori: kebisingan simbol turun, tautan basi
  tertangkap, `memory_edges` mulai dimanfaatkan, dan ada laporan yang deterministik.
- Rex tidak menjawab pertanyaan struktur kode murni (misalnya "fungsi mana yang memanggil X").
  Untuk itu, pengguna dan agen memakai alat graf kode atau pencarian kode biasa secara berdampingan.
- Keputusan ini tidak mengubah kode, skema, atau kontrak MCP. Ia hanya menetapkan arah dan batas.
  Tugas turunan diusulkan dan disetujui secara terpisah.
## Revisit Criteria
Keputusan ini ditinjau ulang bila:
- benchmark `bench/` menunjukkan traversal 2-hop menaikkan recall@5 atau MRR secara berarti tanpa
  regresi latensi atau ukuran hasil, atau
- muncul kebutuhan nyata dari pengguna untuk membaca `graphify-out/graph.json` atau untuk jangkar
  commit berbasis git.
