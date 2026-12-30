import assert from "node:assert/strict";
import test from "node:test";
import { fact, fixture } from "./helpers.mjs";
test("Explicit supersede checks all IDs and authority, including on duplicate content", async (t) => {
  const { store, fail, row } = await fixture(t);
  const [strong, weak] = await store(fact("Protected rule", { source_authority: "user_explicit" }), fact("Draft rule"));
  for (const content of ["Different rule", "Draft rule"]) {
    await fail("memory_store", { entries: [fact(content, { supersedes_ids: [weak.id, strong.id] })] }, /authority/);
  }
  await fail("memory_store", { entries: [fact("Unknown target", { supersedes_ids: ["mem_missing"] })] }, /active/);
  assert.equal(row(strong.id).status, "active");
  assert.equal(row(weak.id).status, "active");
  await store(fact("Better rule", { supersedes_ids: [weak.id], source_authority: "verified_code" }));
  await fail("memory_store", { entries: [fact("Late revision", { supersedes_ids: [weak.id] })] }, /active/);
});

test("keep_winner validates every participant and rolls back a late edge failure", async (t) => {
  const { store, fail, row, db, run } = await fixture(t);
  const [winner, loser, inactive] = await store(
    fact("Strong rule", { topic_key: "rule", source_authority: "user_explicit" }),
    fact("Weak rule", { topic_key: "rule" }), fact("Not current"));
  const resolve = "memory_resolve_conflict";
  await run(resolve, { resolution: "invalidate_all", losing_ids: [inactive.id] });
  const valid = { resolution: "keep_winner", winning_id: winner.id, losing_ids: [loser.id] };
  const auditCount = () => db.prepare("SELECT count(*) n FROM memory_audit_log").get().n;
  const before = auditCount();
  for (const id of ["mem_missing", inactive.id]) {
    await fail(resolve, { ...valid, winning_id: id }, /active/);
    await fail(resolve, { ...valid, losing_ids: [loser.id, id] }, /active/);
  }
  db.exec("CREATE TRIGGER reject_edge BEFORE INSERT ON memory_edges BEGIN SELECT RAISE(ABORT,'edge failed'); END");
  await fail(resolve, valid, /edge failed/);
  assert.equal(row(loser.id).status, "active");
  assert.equal(row(winner.id).conflict_flagged, 1);
  assert.equal(auditCount(), before);
  db.exec("DROP TRIGGER reject_edge");
  const result = await run(resolve, valid);
  assert.equal(result.resolvedCount, 2);
  assert.equal(row(winner.id).conflict_flagged, 0);
  assert.equal(row(loser.id).superseded_by, winner.id);
  assert.equal(db.prepare("SELECT count(*) n FROM memory_edges WHERE edge_type = 'SUPERSEDES'").get().n, 1);
});

test("merge reuses a participant or external winner and also supports fresh content", async (t) => {
  const { store, run, row } = await fixture(t);
  const [a, b, c, d, other] = await store(...["Alpha", "Bravo", "Charlie", "Delta", "Outside"].map((s) => fact(s)));
  const merge = (ids, content) => run("memory_resolve_conflict", {
    resolution: "merge", losing_ids: ids, merged_content: content,
  });
  const first = await merge([a.id, b.id], "Alpha");
  assert.equal(first.activeId, a.id);
  assert.equal(first.resolvedCount, 1);
  assert.deepEqual(first.archivedIds, [b.id]);
  assert.equal(row(b.id).superseded_by, a.id);
  const second = await merge([c.id, d.id], "Outside");
  assert.equal(second.activeId, other.id);
  assert.deepEqual(second.archivedIds, [c.id, d.id]);
  assert.equal(row(other.id).status, "active");
  const third = await merge([other.id, a.id], "Fresh consolidated decision");
  assert.equal(row(third.activeId).status, "active");
  assert.equal(row(other.id).superseded_by, third.activeId);
  assert.equal(row(a.id).superseded_by, third.activeId);
});

