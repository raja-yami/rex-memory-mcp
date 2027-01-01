import assert from "node:assert/strict";
import test from "node:test";
import { fixture, fact } from "./helpers.mjs";

test("unicode61 does not stem Indonesian affixes, Rex expands leading substrings", async t => {
  const { db, store, run } = await fixture(t);
  await store(fact("Menyimpan laporan"), fact("Tersimpan otomatis"), fact("Penyimpanan lokal"));
  const matches = db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?");
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 4);
  assert.equal(matches.get("simpan").n, 0);
  for (const word of ["menyimpan", "tersimpan", "penyimpanan"]) {
    assert.equal(matches.get(word).n, 1);
  }
  const search = async query => (await run("memory_retrieve", { query })).items.map(item => item.content);
  assert.deepEqual(await search("simpan"), []);
  assert.deepEqual(await search("penyimpan"), ["Penyimpanan lokal"]);
});

test("reduplication, paths and code-switched queries use separate unicode61 tokens", async t => {
  const { db, store, run } = await fixture(t);
  const content = "Jangan ubah-ubah file-file di src/data-cache.ts saat build node:sqlite";
  await store(fact(content), fact("Ubah satu file saja"));
  const count = db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?");
  assert.equal(count.get("file").n, 2);
  for (const phrase of ["file file", "ubah ubah", "src data cache ts", "node sqlite"]) {
    assert.equal(count.get('"' + phrase + '"').n, 1);
  }
  for (const query of ["file-file", "ubah-ubah", "src/data-cache.ts", "node:sqlite", "saat build"]) {
    const result = await run("memory_retrieve", { query });
    assert.equal(result.retrievalMode, "lexical-bm25-graph");
    assert.equal(result.items[0].content, content);
  }
});
