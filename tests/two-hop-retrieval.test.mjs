import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { registerSourceModules, session, tempRoot } from "./helpers.mjs";

registerSourceModules();

function makeProject(t) {
  const root = tempRoot(t, "rex-two-hop-");
  const project = path.join(root, "proj");
  fs.mkdirSync(project, { recursive: true });
  return { root, project, dataDir: path.join(root, "data") };
}

test("parseBooleanFlag defaults to false and enables 2-hop only for '1' or 'true'", async () => {
  const { parseBooleanFlag } = await import("../src/config/env.ts");
  assert.equal(parseBooleanFlag(undefined), false);
  assert.equal(parseBooleanFlag(""), false);
  assert.equal(parseBooleanFlag("0"), false);
  assert.equal(parseBooleanFlag("false"), false);
  assert.equal(parseBooleanFlag("yes"), false);
  assert.equal(parseBooleanFlag("1"), true);
  assert.equal(parseBooleanFlag("true"), true);
  assert.equal(parseBooleanFlag(" TRUE "), true);
});

test("REX_ENABLE_2HOP discovers 2-hop entity-bridge, SUPERSEDES, and CONFLICTS_WITH targets while keeping default OFF unchanged", async (t) => {
  const { project, dataDir } = makeProject(t);

  let bridgeTargetId = "";
  let supersededOldId = "";
  let replacementNewId = "";
  let conflictWinnerId = "";

  // Populate graph using default session (2-hop OFF).
  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    // 1. Shared non-hub entity bridge: Seed -> MonotonicFrameClock -> Target (zero lexical overlap with query)
    const bridgeBatch = await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "GatewayIngressFilter in src/gateway/filter.ts delegates frame timing to MonotonicFrameClock.",
          tier: "semantic",
          file_paths: ["src/gateway/filter.ts"],
          symbols: ["GatewayIngressFilter", "MonotonicFrameClock"],
          source_authority: "verified_code",
        },
        {
          content: "Backward NTP wall-clock jumps produced negative durations; read elapsed ticks strictly via hrtime bigint.",
          tier: "episodic",
          file_paths: ["src/clock/monotonic.ts"],
          symbols: ["MonotonicFrameClock"],
          source_authority: "verified_code",
        },
      ],
    });
    bridgeTargetId = bridgeBatch.stored[1].id;

    // 2. SUPERSEDES chain: Old mentions LegacyTokenCipher; New supersedes Old with completely new vocabulary
    const oldBatch = await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "LegacyTokenCipher encrypted local payloads using static symmetric passphrases on disk.",
          tier: "semantic",
          file_paths: ["src/legacy/cipher.ts"],
          symbols: ["LegacyTokenCipher"],
          source_authority: "verified_code",
        },
      ],
    });
    supersededOldId = oldBatch.stored[0].id;

    const newBatch = await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Session envelopes are signed in memory with ephemeral Ed25519 keypairs rotated at process startup.",
          tier: "semantic",
          file_paths: ["src/auth/ed25519-ring.ts"],
          symbols: ["EphemeralEd25519Ring"],
          supersedes_ids: [supersededOldId],
          source_authority: "user_explicit",
        },
      ],
    });
    replacementNewId = newBatch.stored[0].id;

    // 3. CONFLICTS_WITH edge: Winner stored as user_explicit, Flagged stored as agent_inferred on same topic_key
    const winnerBatch = await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Keep SQLite synchronous pragma at NORMAL under WAL mode so crash recovery never corrupts committed pages.",
          tier: "procedural",
          topic_key: "storage.wal_durability_policy",
          file_paths: ["src/storage/wal-pragmas.ts"],
          symbols: ["applyWalDurability"],
          source_authority: "user_explicit",
        },
      ],
    });
    conflictWinnerId = winnerBatch.stored[0].id;

    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "Enable UnsafeJournalOffFlag in bulk CLI imports to bypass filesystem flush barriers.",
          tier: "procedural",
          topic_key: "storage.wal_durability_policy",
          file_paths: ["src/cli/import-fast.ts"],
          symbols: ["UnsafeJournalOffFlag"],
          source_authority: "agent_inferred",
        },
      ],
    });
  });

  // Default OFF (unset and explicit "0"): must match byte-for-byte and NOT pull zero-overlap 2-hop episodic/semantic targets.
  const { result: offUnset } = await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => ({
    bridge: await call("memory_retrieve", {
      project_path: project,
      query: "GatewayIngressFilter sudden allowance drop",
      active_files: ["src/gateway/filter.ts"],
      max_tokens: 1200,
    }),
    supersede: await call("memory_retrieve", {
      project_path: project,
      query: "Replacement after retiring LegacyTokenCipher",
      max_tokens: 1200,
    }),
  }));

  const { result: offZero } = await session(
    { REX_MEMORY_DIR: dataDir, REX_ENABLE_2HOP: "0" },
    async ({ call }) => ({
      bridge: await call("memory_retrieve", {
        project_path: project,
        query: "GatewayIngressFilter sudden allowance drop",
        active_files: ["src/gateway/filter.ts"],
        max_tokens: 1200,
      }),
      supersede: await call("memory_retrieve", {
        project_path: project,
        query: "Replacement after retiring LegacyTokenCipher",
        max_tokens: 1200,
      }),
    })
  );

  assert.deepEqual(
    offUnset.bridge.items.map((i) => ({ id: i.id, score: i.score })),
    offZero.bridge.items.map((i) => ({ id: i.id, score: i.score }))
  );
  assert.equal(
    offUnset.bridge.items.some((i) => i.id === bridgeTargetId),
    false,
    "2-hop episodic target with zero lexical overlap must not appear when REX_ENABLE_2HOP is off"
  );
  assert.equal(
    offUnset.supersede.items.some((i) => i.id === replacementNewId),
    false,
    "2-hop SUPERSEDES replacement with zero lexical overlap must not appear when REX_ENABLE_2HOP is off"
  );

  // Opt-in ON (REX_ENABLE_2HOP=1): finds all 3 two-hop targets and never leaks superseded memories.
  const { result: onRes } = await session(
    { REX_MEMORY_DIR: dataDir, REX_ENABLE_2HOP: "1" },
    async ({ call }) => ({
      bridge: await call("memory_retrieve", {
        project_path: project,
        query: "GatewayIngressFilter sudden allowance drop",
        active_files: ["src/gateway/filter.ts"],
        max_tokens: 1200,
      }),
      supersede: await call("memory_retrieve", {
        project_path: project,
        query: "Replacement after retiring LegacyTokenCipher",
        max_tokens: 1200,
      }),
      conflict: await call("memory_retrieve", {
        project_path: project,
        query: "Policy contradicting UnsafeJournalOffFlag",
        active_files: ["src/cli/import-fast.ts"],
        max_tokens: 1200,
      }),
    })
  );

  assert.equal(
    onRes.bridge.items.some((i) => i.id === bridgeTargetId),
    true,
    "REX_ENABLE_2HOP=1 must discover 2-hop shared-entity target"
  );
  assert.equal(
    onRes.supersede.items.some((i) => i.id === replacementNewId),
    true,
    "REX_ENABLE_2HOP=1 must traverse SUPERSEDES edge from superseded symbol match to active replacement"
  );
  assert.equal(
    onRes.supersede.items.some((i) => i.id === supersededOldId),
    false,
    "Superseded memory itself must never be returned when include_history is false"
  );
  assert.equal(
    onRes.conflict.items.some((i) => i.id === conflictWinnerId),
    true,
    "REX_ENABLE_2HOP=1 must traverse CONFLICTS_WITH edge to active authoritative counterpart"
  );
});

test("REX_ENABLE_2HOP suppresses high-degree hub entities while traversing specific low-degree entities", async (t) => {
  const { project, dataDir } = makeProject(t);

  let specificNeighborId = "";
  const hubNoiseIds = [];

  await session({ REX_MEMORY_DIR: dataDir }, async ({ call }) => {
    // Seed memory shares BOTH a noisy hub symbol (degree 9 > maxHubDegree 6) and a specific symbol (degree 2 <= 6).
    await call("memory_store", {
      project_path: project,
      entries: [
        {
          content: "OrderCheckoutController coordinates SpecificIdempotencyLedger within GlobalAppContainer.",
          tier: "semantic",
          file_paths: ["src/orders/checkout.ts"],
          symbols: ["OrderCheckoutController", "SpecificIdempotencyLedger", "GlobalAppContainer"],
          source_authority: "verified_code",
        },
        {
          content: "Repeated payment retries dedup against composite merchant nonce keys with 24-hour retention.",
          tier: "episodic",
          file_paths: ["src/orders/idempotency-ledger.ts"],
          symbols: ["SpecificIdempotencyLedger"],
          source_authority: "verified_code",
        },
      ],
    }).then((res) => {
      specificNeighborId = res.stored[1].id;
    });

    // Attach 8 unrelated episodic memories to GlobalAppContainer so its degree is 9 (> 6).
    const hubEntries = [];
    for (let i = 0; i < 8; i++) {
      hubEntries.push({
        content: `Unrelated telemetry adapter note #${i} registered on root container lifecycle hook.`,
        tier: "episodic",
        file_paths: [`src/telemetry/sink-${i}.ts`],
        symbols: ["GlobalAppContainer"],
        source_authority: "agent_inferred",
      });
    }
    const hubRes = await call("memory_store", {
      project_path: project,
      entries: hubEntries,
    });
    for (const s of hubRes.stored) hubNoiseIds.push(s.id);
  });

  const { result } = await session(
    { REX_MEMORY_DIR: dataDir, REX_ENABLE_2HOP: "1" },
    ({ call }) =>
      call("memory_retrieve", {
        project_path: project,
        query: "OrderCheckoutController duplicate charge handling",
        active_files: ["src/orders/checkout.ts"],
        max_tokens: 1200,
      })
  );

  const returnedIds = new Set(result.items.map((i) => i.id));
  assert.equal(returnedIds.has(specificNeighborId), true, "low-degree specific entity bridge must be traversed");
  for (const noiseId of hubNoiseIds) {
    assert.equal(returnedIds.has(noiseId), false, `high-degree hub entity neighbor ${noiseId} must be suppressed`);
  }
});
