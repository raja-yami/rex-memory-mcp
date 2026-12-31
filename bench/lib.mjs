export const VALID_TIERS = ["working", "episodic", "semantic", "procedural"];
export const VALID_SPLITS = ["tune", "test"];
export const VALID_CATEGORIES = [
  "general",
  "file_symbol",
  "entity_noise",
  "stale_link",
  "conflict_supersede",
];
export const VALID_MODES = ["bm25-only", "hybrid"];
export const VALID_DIFFICULTIES = ["standard", "hard"];
export const VALID_HARD_PATTERNS = ["paraphrase", "distractor", "two_hop", "case_collision"];

export const REGRESSION_MAX_REL_DROP = 0.05;
export const REGRESSION_MIN_QUERY_DROP = 2;

export function roundTo(value, decimals) {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function validateCorpus(corpus) {
  const errors = [];
  if (!corpus || typeof corpus !== "object") {
    return ["Corpus must be a JSON object."];
  }
  if (!Array.isArray(corpus.workspaceFiles) || corpus.workspaceFiles.length === 0) {
    errors.push("Corpus must contain a non-empty workspaceFiles array.");
  }
  if (!Array.isArray(corpus.memories) || corpus.memories.length === 0) {
    errors.push("Corpus must contain a non-empty memories array.");
  }
  if (!Array.isArray(corpus.queries) || corpus.queries.length === 0) {
    errors.push("Corpus must contain a non-empty queries array.");
  }
  if (!Array.isArray(corpus.knownNoiseTerms)) {
    errors.push("Corpus must contain a knownNoiseTerms array.");
  }

  const memoryKeys = new Set();
  for (const mem of corpus.memories ?? []) {
    if (!mem.key || typeof mem.key !== "string") {
      errors.push("Every memory must have a string key.");
      continue;
    }
    if (memoryKeys.has(mem.key)) {
      errors.push(`Duplicate memory key: '${mem.key}'.`);
    }
    memoryKeys.add(mem.key);
    if (!VALID_TIERS.includes(mem.tier)) {
      errors.push(`Memory '${mem.key}' has invalid tier '${mem.tier}'.`);
    }
    if (typeof mem.content !== "string" || mem.content.trim().length < 3) {
      errors.push(`Memory '${mem.key}' must have non-empty content.`);
    }
    for (const supKey of mem.supersedesKeys ?? []) {
      if (!memoryKeys.has(supKey)) {
        errors.push(`Memory '${mem.key}' supersedes unknown or later key '${supKey}'.`);
      }
    }
  }

  for (const res of corpus.conflictResolutions ?? []) {
    if (res.resolution === "keep_winner") {
      if (!memoryKeys.has(res.winningKey)) {
        errors.push(`Conflict resolution references unknown winningKey '${res.winningKey}'.`);
      }
    } else if (res.resolution === "merge") {
      if (!res.resultKey || typeof res.resultKey !== "string") {
        errors.push("Merge conflict resolution must specify resultKey.");
      } else if (memoryKeys.has(res.resultKey)) {
        errors.push(`Duplicate merge resultKey '${res.resultKey}'.`);
      } else {
        memoryKeys.add(res.resultKey);
      }
    } else if (res.resolution !== "invalidate_all") {
      errors.push(`Invalid conflict resolution '${res.resolution}'.`);
    }
    for (const losingKey of res.losingKeys ?? []) {
      if (!memoryKeys.has(losingKey)) {
        errors.push(`Conflict resolution references unknown losingKey '${losingKey}'.`);
      }
    }
  }

  const queryIds = new Set();
  for (const q of corpus.queries ?? []) {
    if (!q.id || typeof q.id !== "string") {
      errors.push("Every query must have a string id.");
      continue;
    }
    if (queryIds.has(q.id)) {
      errors.push(`Duplicate query id: '${q.id}'.`);
    }
    queryIds.add(q.id);
    if (!VALID_SPLITS.includes(q.split)) {
      errors.push(`Query '${q.id}' has invalid split '${q.split}'.`);
    }
    if (!VALID_CATEGORIES.includes(q.category)) {
      errors.push(`Query '${q.id}' has invalid category '${q.category}'.`);
    }
    const difficulty = q.difficulty ?? "standard";
    if (!VALID_DIFFICULTIES.includes(difficulty)) {
      errors.push(`Query '${q.id}' has invalid difficulty '${q.difficulty}'.`);
    }
    if (q.hardPattern !== undefined) {
      if (difficulty !== "hard") {
        errors.push(`Query '${q.id}' specifies hardPattern without difficulty='hard'.`);
      } else if (!VALID_HARD_PATTERNS.includes(q.hardPattern)) {
        errors.push(`Query '${q.id}' has invalid hardPattern '${q.hardPattern}'.`);
      }
    }
    if (!q.request || typeof q.request.query !== "string" || q.request.query.trim().length < 2) {
      errors.push(`Query '${q.id}' must have request.query.`);
    }
    if (!Array.isArray(q.expectedKeys) || q.expectedKeys.length === 0) {
      errors.push(`Query '${q.id}' must have non-empty expectedKeys.`);
    } else {
      for (const ek of q.expectedKeys) {
        if (!memoryKeys.has(ek)) {
          errors.push(`Query '${q.id}' expects unknown memory key '${ek}'.`);
        }
      }
    }
    for (const fk of q.forbiddenKeys ?? []) {
      if (!memoryKeys.has(fk)) {
        errors.push(`Query '${q.id}' forbids unknown memory key '${fk}'.`);
      }
    }
  }

  return errors;
}

export function evaluateQueryResult(query, returnedKeys, tokensUsed, latencyMs = 0) {
  const expectedSet = new Set(query.expectedKeys);
  const forbiddenSet = new Set(query.forbiddenKeys ?? []);
  const top1 = returnedKeys.slice(0, 1);
  const top3 = returnedKeys.slice(0, 3);
  const top5 = returnedKeys.slice(0, 5);

  const hitCount = (slice) => slice.filter((k) => expectedSet.has(k)).length;
  const expectedTotal = expectedSet.size;

  const firstRelevantIdx = returnedKeys.findIndex((k) => expectedSet.has(k));
  const reciprocalRank = firstRelevantIdx >= 0 ? 1 / (firstRelevantIdx + 1) : 0;

  return {
    id: query.id,
    split: query.split,
    category: query.category,
    difficulty: query.difficulty ?? "standard",
    hardPattern: query.hardPattern ?? null,
    recallAt1: hitCount(top1) / expectedTotal,
    recallAt3: hitCount(top3) / expectedTotal,
    recallAt5: hitCount(top5) / expectedTotal,
    reciprocalRank,
    tokensUsed,
    latencyMs: roundTo(Number(latencyMs), 3),
    forbiddenHitAt5: top5.some((k) => forbiddenSet.has(k)),
    firstRelevantRank: firstRelevantIdx >= 0 ? firstRelevantIdx + 1 : null,
    returnedTop5: top5,
  };
}

export function computePercentile(values, percentile) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function aggregateMetrics(records) {
  const n = records.length;
  if (n === 0) {
    return {
      queryCount: 0,
      recallAt1: 0,
      recallAt3: 0,
      recallAt5: 0,
      recallAt5Sum: 0,
      mrr: 0,
      mrrSum: 0,
      avgTokensUsed: 0,
      p95TokensUsed: 0,
      avgMs: 0,
      p95Ms: 0,
      forbiddenHitsAt5: 0,
    };
  }

  let r1Sum = 0;
  let r3Sum = 0;
  let r5Sum = 0;
  let mrrSum = 0;
  let tokSum = 0;
  let msSum = 0;
  let forbiddenHits = 0;
  const tokenValues = [];
  const latencyValues = [];

  for (const rec of records) {
    r1Sum += rec.recallAt1;
    r3Sum += rec.recallAt3;
    r5Sum += rec.recallAt5;
    mrrSum += rec.reciprocalRank;
    tokSum += rec.tokensUsed;
    const ms = Number(rec.latencyMs ?? 0);
    msSum += ms;
    tokenValues.push(rec.tokensUsed);
    latencyValues.push(ms);
    if (rec.forbiddenHitAt5) forbiddenHits++;
  }

  return {
    queryCount: n,
    recallAt1: roundTo(r1Sum / n, 6),
    recallAt3: roundTo(r3Sum / n, 6),
    recallAt5: roundTo(r5Sum / n, 6),
    recallAt5Sum: roundTo(r5Sum, 6),
    mrr: roundTo(mrrSum / n, 6),
    mrrSum: roundTo(mrrSum, 6),
    avgTokensUsed: roundTo(tokSum / n, 2),
    p95TokensUsed: roundTo(computePercentile(tokenValues, 95), 2),
    avgMs: roundTo(msSum / n, 2),
    p95Ms: roundTo(computePercentile(latencyValues, 95), 2),
    forbiddenHitsAt5: forbiddenHits,
  };
}

export function summarizeQueryResults(queryRecords) {
  const overall = aggregateMetrics(queryRecords);
  const tune = aggregateMetrics(queryRecords.filter((r) => r.split === "tune"));
  const test = aggregateMetrics(queryRecords.filter((r) => r.split === "test"));
  const byCategory = {};
  for (const category of VALID_CATEGORIES) {
    const subset = queryRecords.filter((r) => r.category === category);
    if (subset.length > 0) {
      byCategory[category] = {
        overall: aggregateMetrics(subset),
        tune: aggregateMetrics(subset.filter((r) => r.split === "tune")),
        test: aggregateMetrics(subset.filter((r) => r.split === "test")),
      };
    }
  }
  const byDifficulty = {};
  for (const difficulty of VALID_DIFFICULTIES) {
    const subset = queryRecords.filter((r) => (r.difficulty ?? "standard") === difficulty);
    if (subset.length > 0) {
      const entry = {
        overall: aggregateMetrics(subset),
        tune: aggregateMetrics(subset.filter((r) => r.split === "tune")),
        test: aggregateMetrics(subset.filter((r) => r.split === "test")),
      };
      if (difficulty === "hard") {
        const byPattern = {};
        for (const pattern of VALID_HARD_PATTERNS) {
          const patSubset = subset.filter((r) => r.hardPattern === pattern);
          if (patSubset.length > 0) {
            byPattern[pattern] = {
              overall: aggregateMetrics(patSubset),
              tune: aggregateMetrics(patSubset.filter((r) => r.split === "tune")),
              test: aggregateMetrics(patSubset.filter((r) => r.split === "test")),
            };
          }
        }
        entry.byPattern = byPattern;
      }
      byDifficulty[difficulty] = entry;
    }
  }
  return { splits: { overall, tune, test }, byCategory, byDifficulty };
}

/**
 * Compares a benchmark mode result against its baseline entry on the held-out `test` split.
 * Fails when recall@5 or MRR drops by > 5% relative OR >= 2 queries (query-equivalents).
 */
export function checkRegression(mode, currentEntry, baselineEntry) {
  const reasons = [];
  const comparisons = [];

  if (!baselineEntry || baselineEntry.status !== "verified" || !baselineEntry.splits?.test) {
    return {
      mode,
      ok: false,
      reasons: [`Baseline for mode '${mode}' is missing or unverified.`],
      comparisons,
    };
  }

  const baseTest = baselineEntry.splits.test;
  const currTest = currentEntry?.splits?.test;
  if (!currTest || currTest.queryCount === 0) {
    return {
      mode,
      ok: false,
      reasons: [`Current benchmark result for mode '${mode}' has no 'test' split metrics.`],
      comparisons,
    };
  }

  for (const metric of ["recallAt5", "mrr"]) {
    const baseVal = Number(baseTest[metric]);
    const currVal = Number(currTest[metric]);
    const drop = baseVal - currVal;
    const relativeDrop = baseVal > 0 ? drop / baseVal : (currVal < baseVal ? 1 : 0);

    const sumKey = `${metric}Sum`;
    const hasExactSums =
      baseTest.queryCount === currTest.queryCount &&
      typeof baseTest[sumKey] === "number" &&
      typeof currTest[sumKey] === "number";
    const queryDrop = hasExactSums
      ? baseTest[sumKey] - currTest[sumKey]
      : drop * currTest.queryCount;

    const failedRelative = relativeDrop > REGRESSION_MAX_REL_DROP + 1e-9;
    const failedAbsolute = queryDrop >= REGRESSION_MIN_QUERY_DROP - 1e-6;
    const passed = !failedRelative && !failedAbsolute;

    comparisons.push({
      metric,
      baseline: roundTo(baseVal, 6),
      current: roundTo(currVal, 6),
      drop: roundTo(drop, 6),
      relativeDropPct: roundTo(relativeDrop * 100, 2),
      queryDrop: roundTo(queryDrop, 4),
      passed,
    });

    if (!passed) {
      const triggers = [];
      if (failedRelative) triggers.push(`relative drop ${roundTo(relativeDrop * 100, 2)}% > 5%`);
      if (failedAbsolute) triggers.push(`query drop ${roundTo(queryDrop, 4)} >= 2`);
      reasons.push(
        `[${mode}] test.${metric} regressed (${roundTo(baseVal, 4)} -> ${roundTo(currVal, 4)}; ${triggers.join(" and ")}).`
      );
    }
  }

  let hardTest = null;
  const baseHardTest = baselineEntry.byDifficulty?.hard?.test;
  const currHardTest = currentEntry?.byDifficulty?.hard?.test;
  if (baseHardTest && currHardTest && currHardTest.queryCount > 0) {
    hardTest = {
      queryCount: currHardTest.queryCount,
      recallAt1: {
        baseline: roundTo(Number(baseHardTest.recallAt1), 6),
        current: roundTo(Number(currHardTest.recallAt1), 6),
      },
      recallAt5: {
        baseline: roundTo(Number(baseHardTest.recallAt5), 6),
        current: roundTo(Number(currHardTest.recallAt5), 6),
      },
      mrr: {
        baseline: roundTo(Number(baseHardTest.mrr), 6),
        current: roundTo(Number(currHardTest.mrr), 6),
      },
    };
  }

  return {
    mode,
    ok: reasons.length === 0,
    reasons,
    comparisons,
    ...(hardTest ? { hardTest } : {}),
  };
}

export function formatSummaryTable(modeResult) {
  const lines = [];
  lines.push(`=== Mode: ${modeResult.mode} (${modeResult.retrievalMode}) ===`);
  const header = [
    "Split".padEnd(10),
    "N".padStart(3),
    "R@1".padStart(7),
    "R@3".padStart(7),
    "R@5".padStart(7),
    "MRR".padStart(7),
    "AvgTok".padStart(8),
    "P95Tok".padStart(8),
    "AvgMs".padStart(7),
    "P95Ms".padStart(7),
    "Forb@5".padStart(7),
  ].join(" ");
  lines.push(header);
  lines.push("-".repeat(header.length));

  const rows = [
    ["overall", modeResult.splits.overall],
    ["tune", modeResult.splits.tune],
    ["test", modeResult.splits.test],
  ];
  const hard = modeResult.byDifficulty?.hard;
  if (hard?.overall?.queryCount > 0) {
    rows.push(["hard:all", hard.overall]);
    rows.push(["hard:tune", hard.tune]);
    rows.push(["hard:test", hard.test]);
  }

  for (const [label, s] of rows) {
    lines.push(
      [
        label.padEnd(10),
        String(s.queryCount).padStart(3),
        s.recallAt1.toFixed(4).padStart(7),
        s.recallAt3.toFixed(4).padStart(7),
        s.recallAt5.toFixed(4).padStart(7),
        s.mrr.toFixed(4).padStart(7),
        s.avgTokensUsed.toFixed(1).padStart(8),
        s.p95TokensUsed.toFixed(1).padStart(8),
        Number(s.avgMs ?? 0).toFixed(2).padStart(7),
        Number(s.p95Ms ?? 0).toFixed(2).padStart(7),
        String(s.forbiddenHitsAt5).padStart(7),
      ].join(" ")
    );
  }

  if (modeResult.corpusStats) {
    const c = modeResult.corpusStats;
    lines.push(
      `Corpus: active=${c.activeMemories}/${c.totalMemories}, superseded=${c.supersededMemories}, ` +
        `symbolEntities/activeMem=${c.symbolEntitiesPerMemory.toFixed(4)}, ` +
        `autoSymbols/activeMem=${c.autoExtractedSymbolsPerMemory.toFixed(4)}, ` +
        `knownNoiseSymbols/activeMem=${c.knownNoiseSymbolsPerMemory.toFixed(4)}`
    );
  }

  return lines.join("\n");
}
