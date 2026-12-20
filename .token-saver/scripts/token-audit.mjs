#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const EXAMPLE_RATES = [
  { id: "anthropic/claude-fable-5.2", input: 8.0, output: 40.0, cacheRead: 0.2, cacheWrite: 10.0 },
  { id: "openai/gpt-6.3-astra", input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite: 8.0 },
  { id: "anthropic/claude-opus-5.5", input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 5.0 },
  { id: "anthropic/claude-sonnet-5.5", input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
  { id: "google/gemini-4-neon", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.0 },
  { id: "anthropic/claude-haiku", input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  { id: "openai/gpt-6-luna", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.1 },
  { id: "openai/gpt-6.2-sol", input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 2.0 },
  { id: "deepseek/deepseek-v4.1-flash-1214", input: 0.034, output: 0.46, cacheRead: 0.009, cacheWrite: 0.034 },
  { id: "qwen/qwen3-coder", input: 0.3, output: 1.0, cacheRead: 0.1, cacheWrite: 0.3 },
  { id: "anthropic/claude-opus-4-6", input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  { id: "anthropic/claude-opus-4-5", input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 },
  { id: "anthropic/claude-opus-4-1", input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  { id: "anthropic/claude-opus-4", input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  { id: "anthropic/claude-sonnet-4-6", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "anthropic/claude-sonnet-4-5", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "anthropic/claude-sonnet-4", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "anthropic/claude-3-7-sonnet", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "anthropic/claude-3-5-sonnet", input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { id: "anthropic/claude-haiku-4-5", input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 },
  { id: "anthropic/claude-3-5-haiku", input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  { id: "openai/gpt-5", input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 },
  { id: "openai/gpt-5-mini", input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite: 0.25 },
  { id: "openai/gpt-4.1", input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  { id: "openai/gpt-4.1-mini", input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  { id: "openai/gpt-4o", input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 2.5 },
  { id: "openai/gpt-4o-mini", input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  { id: "openai/o3", input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  { id: "openai/o4-mini", input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 }
];

const SNAPSHOT_SUFFIX_RE = /^(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{4}|latest)$/;

function matchExampleRate(name) {
  const exact = EXAMPLE_RATES.find(({ id }) => id === name || id.split("/")[1] === name);
  if (exact) return exact;
  let best = null;
  let bestLen = 0;
  for (const rate of EXAMPLE_RATES) {
    const shortId = rate.id.split("/")[1];
    for (const key of [rate.id, shortId]) {
      if (name.startsWith(key + "-") && key.length > bestLen && SNAPSHOT_SUFFIX_RE.test(name.slice(key.length + 1))) {
        best = rate;
        bestLen = key.length;
      }
    }
  }
  return best;
}

function loadRates(file) {
  const rates = JSON.parse(readFileSync(file, "utf8"));
  if (!rates || typeof rates !== "object" || Array.isArray(rates)) {
    throw new Error("Expected a JSON object keyed by model ID");
  }
  for (const [id, rate] of Object.entries(rates)) {
    for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
      if (!Number.isFinite(rate?.[key]) || rate[key] < 0) {
        throw new Error(`${id}: ${key} must be a nonnegative price per million tokens`);
      }
    }
  }
  return new Map(Object.entries(rates));
}

function parseArgs(argv) {
  let jsonMode = false;
  let claudeRecent = null;
  let ratesPath;
  const files = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(
        "Usage: node token-audit.mjs [path/to/session.jsonl ... | --claude-recent N] [--rates prices.json] [--json]\n"
      );
      process.exit(0);
    }
    if (arg === "--json") {
      jsonMode = true;
      continue;
    }
    if (arg === "--rates" || arg.startsWith("--rates=")) {
      ratesPath = arg === "--rates" ? argv[++i] : arg.slice("--rates=".length);
      if (!ratesPath || (arg === "--rates" && ratesPath.startsWith("-"))) {
        throw new Error("--rates requires a JSON file path");
      }
      continue;
    }
    if (arg === "--claude-recent" || arg.startsWith("--claude-recent=")) {
      const next = arg === "--claude-recent" ? argv[++i] : arg.slice("--claude-recent=".length);
      claudeRecent = Number(next);
      if (!/^\d+$/.test(next) || !Number.isSafeInteger(claudeRecent) || claudeRecent < 1) {
        process.stderr.write("[token-audit] --claude-recent requires a positive integer\n");
        process.exit(2);
      }
      continue;
    }
    if (arg.startsWith("-")) {
      process.stderr.write(`[token-audit] Unknown option: ${arg}\n`);
      process.exit(2);
    }
    files.push(arg);
  }

  if (files.length && claudeRecent !== null) {
    process.stderr.write("[token-audit] Pass explicit files or --claude-recent, not both\n");
    process.exit(2);
  }

  return { jsonMode, claudeRecent, files, ratesPath };
}

function findRecentClaudeSessions(limit) {
  const projectsRoot = path.join(os.homedir(), ".claude", "projects");
  if (!existsSync(projectsRoot)) return [];

  const found = [];
  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const st = statSync(fullPath);
          found.push({ path: fullPath, mtimeMs: st.mtimeMs });
        } catch {
          // Skip unreadable files
        }
      }
    }
  }

  walk(projectsRoot);
  return found
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit)
    .map((item) => item.path);
}

function measureContentChars(content) {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    return content.reduce((sum, part) => sum + measureContentChars(part), 0);
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text.length;
    if (content.content !== undefined) return measureContentChars(content.content);
    return JSON.stringify(content).length;
  }
  return 0;
}

function summarizeToolInput(input) {
  if (!input || typeof input !== "object") return "";
  const candidate = input.file_path ?? input.path ?? input.command ?? input.pattern ?? "";
  if (typeof candidate !== "string") return "";
  return candidate.replace(/\s+/g, " ").trim().slice(0, 56);
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object") return null;

  const details = usage.prompt_tokens_details ?? usage.input_tokens_details;
  const inclusiveInput = usage.prompt_tokens !== undefined || usage.input_tokens_details !== undefined;
  const input = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const cacheReadTokens = details?.cached_tokens ?? usage.cache_read_input_tokens ?? usage.cached_tokens ?? 0;
  const cacheWriteTokens = details?.cache_write_tokens ?? usage.cache_creation_input_tokens ?? 0;
  const outputTokens = usage.completion_tokens ?? usage.output_tokens ?? 0;
  const counts = [input, cacheReadTokens, cacheWriteTokens, outputTokens];
  if (!counts.every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  const inputTokens = inclusiveInput ? input - cacheReadTokens - cacheWriteTokens : input;
  const totalCheck = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  if (inputTokens < 0 || totalCheck === 0 || !Number.isSafeInteger(totalCheck)) return null;
  return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, totalCheck };
}

function parseSessionFile(filePath) {
  const raw = readFileSync(filePath, "utf8");
  const lines = raw.split("\n");
  const usageByMsgId = new Map();
  const anonymousUsages = [];
  const toolUseLookup = new Map();
  const bloats = [];
  let skipped = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      skipped++;
      continue;
    }

    const msg = entry.message ?? entry;
    const content = msg?.content;

    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_use" && block.id) {
          const detail = summarizeToolInput(block.input);
          toolUseLookup.set(block.id, detail ? `${block.name}(${detail})` : block.name || "tool");
        }
        if (block.type === "tool_result") {
          const chars = measureContentChars(block.content);
          if (chars > 0) {
            const label = toolUseLookup.get(block.tool_use_id) || `tool_result line ${i + 1}`;
            bloats.push({
              source: path.basename(filePath),
              line: i + 1,
              label,
              chars,
              estTokens: Math.ceil(chars / 4)
            });
          }
        }
      }
    } else if (entry.toolUseResult) {
      const chars = measureContentChars(entry.toolUseResult);
      if (chars > 0) {
        bloats.push({
          source: path.basename(filePath),
          line: i + 1,
          label: `toolUseResult line ${i + 1}`,
          chars,
          estTokens: Math.ceil(chars / 4)
        });
      }
    }

    const rawUsage = entry.message?.usage ?? entry.usage ?? entry.result?.usage;
    const norm = normalizeUsage(rawUsage);
    if (!norm && rawUsage != null) skipped++;
    if (norm) {
      const model = entry.message?.model ?? entry.model ?? entry.result?.model;
      const record = {
        model: typeof model === "string" && model.trim() ? model.trim() : "unknown",
        inputTokens: norm.inputTokens,
        cacheReadTokens: norm.cacheReadTokens,
        cacheWriteTokens: norm.cacheWriteTokens,
        outputTokens: norm.outputTokens
      };
      const msgId = entry.message?.id ?? entry.id;
      if (msgId) {
        const prev = usageByMsgId.get(msgId);
        const prevTotal = prev
          ? prev.inputTokens + prev.cacheReadTokens + prev.cacheWriteTokens + prev.outputTokens
          : -1;
        if (norm.totalCheck >= prevTotal) {
          usageByMsgId.set(msgId, record);
        }
      } else {
        anonymousUsages.push(record);
      }
    }
  }

  return {
    usages: [...usageByMsgId.values(), ...anonymousUsages],
    bloats,
    skipped
  };
}

function calcCost(u, rate) {
  return (
    (u.inputTokens / 1_000_000) * rate.input +
    (u.cacheReadTokens / 1_000_000) * rate.cacheRead +
    (u.cacheWriteTokens / 1_000_000) * rate.cacheWrite +
    (u.outputTokens / 1_000_000) * rate.output
  );
}

function formatNum(n) {
  return Math.round(n).toLocaleString("en-US");
}

function main() {
  const { jsonMode, claudeRecent, files, ratesPath } = parseArgs(process.argv.slice(2));
  const rates = ratesPath && loadRates(ratesPath);
  const targetFiles = files.length > 0 ? files : findRecentClaudeSessions(claudeRecent ?? 5);

  if (targetFiles.length === 0) {
    throw new Error("No JSONL transcripts found. Pass an explicit .jsonl path or run from a machine with ~/.claude/projects transcripts.");
  }

  const missing = targetFiles.filter((f) => !existsSync(f));
  if (missing.length > 0) {
    throw new Error(`File not found: ${missing.join(", ")}`);
  }

  const totals = {
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0
  };
  const byModel = new Map();
  const allBloats = [];
  let skipped = 0;

  for (const file of targetFiles) {
    const { usages, bloats, skipped: skippedHere } = parseSessionFile(file);
    skipped += skippedHere;
    allBloats.push(...bloats);

    for (const u of usages) {
      totals.calls += 1;
      totals.inputTokens += u.inputTokens;
      totals.cacheReadTokens += u.cacheReadTokens;
      totals.cacheWriteTokens += u.cacheWriteTokens;
      totals.outputTokens += u.outputTokens;

      const entry = byModel.get(u.model) ?? {
        model: u.model,
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0
      };
      entry.calls += 1;
      entry.inputTokens += u.inputTokens;
      entry.cacheReadTokens += u.cacheReadTokens;
      entry.cacheWriteTokens += u.cacheWriteTokens;
      entry.outputTokens += u.outputTokens;
      byModel.set(u.model, entry);
    }
  }

  const promptDenom = totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
  const cacheHitRatePct = promptDenom > 0 ? (totals.cacheReadTokens / promptDenom) * 100 : null;
  const modelList = Array.from(byModel.values(), (entry) => {
    const name = entry.model.toLowerCase().replace(/^openrouter\//, "");
    const rate = rates
      ? rates.get(entry.model)
      : matchExampleRate(name);
    return { ...entry, estimatedCostUsd: rate ? calcCost(entry, rate) : null };
  }).sort((a, b) => (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1));
  const unpriced = modelList.some((m) => m.estimatedCostUsd === null);
  const estimatedCostUsd = unpriced || !totals.calls
    ? null
    : modelList.reduce((sum, m) => sum + m.estimatedCostUsd, 0);
  const topBloats = allBloats.sort((a, b) => b.chars - a.chars).slice(0, 5);

  const recommendations = [];
  if (skipped) {
    recommendations.push(`Skipped ${skipped} malformed or unsupported records. Totals cover recognized usage only.`);
  }
  if (!totals.calls) {
    recommendations.push("No usable token usage found. Check that the transcript includes usage records.");
  } else if (cacheHitRatePct !== null && cacheHitRatePct < 60) {
    recommendations.push(
      "If these requests share context, check whether the repeated prompt prefix is stable and eligible for caching."
    );
  }
  if (topBloats.length > 0 && topBloats[0].chars >= 8000) {
    recommendations.push(
      `Largest tool output is ${formatNum(topBloats[0].chars)} chars (~${formatNum(topBloats[0].estTokens)} tokens) in ${topBloats[0].label}. Wrap noisy commands with run-lean.mjs and enforce context-guard.mjs.`
    );
  }
  if (recommendations.length === 0) {
    recommendations.push("No issues detected in the available usage data.");
  }

  const report = {
    files: targetFiles,
    totals,
    cacheHitRatePct: cacheHitRatePct === null ? null : Number(cacheHitRatePct.toFixed(1)),
    estimatedCostUsd: estimatedCostUsd === null ? null : Number(estimatedCostUsd.toFixed(4)),
    pricingNote: (rates ? "Using your rate file." : "Illustrative USD rates, not provider billing. Use --rates for your own prices.") +
      (unpriced ? " Total unavailable: no rate for one or more model IDs." : ""),
    byModel: modelList.map((m) => ({
      ...m,
      estimatedCostUsd: m.estimatedCostUsd === null ? null : Number(m.estimatedCostUsd.toFixed(4))
    })),
    topBloats,
    recommendations
  };

  if (jsonMode) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }

  const lines = [
    "=== Token Saver Audit ===",
    `Files audited     : ${targetFiles.length}`,
    `API calls         : ${formatNum(totals.calls)}`,
    `Uncached input    : ${formatNum(totals.inputTokens)} tokens`,
    `Cache read        : ${formatNum(totals.cacheReadTokens)} tokens`,
    `Cache write       : ${formatNum(totals.cacheWriteTokens)} tokens`,
    `Output            : ${formatNum(totals.outputTokens)} tokens`,
    `Cache Hit Rate    : ${cacheHitRatePct === null ? "unavailable" : `${cacheHitRatePct.toFixed(1)}%`}`,
    `Estimated Cost    : ${estimatedCostUsd === null ? "unavailable" : `$${estimatedCostUsd.toFixed(4)} USD`}`,
    report.pricingNote,
    ""
  ];

  if (modelList.length > 0) {
    lines.push("By Model:");
    for (const m of modelList) {
      const price = m.estimatedCostUsd === null ? "unavailable" : `$${m.estimatedCostUsd.toFixed(4)}`;
      lines.push(
        `  - ${m.model}: ${m.calls} calls | ${price} | in=${formatNum(m.inputTokens)} cache_r=${formatNum(m.cacheReadTokens)} cache_w=${formatNum(m.cacheWriteTokens)} out=${formatNum(m.outputTokens)}`
      );
    }
    lines.push("");
  }

  lines.push("Largest tool results:");
  if (topBloats.length === 0) {
    lines.push("  (no tool_result entries recorded)");
  } else {
    topBloats.forEach((b, idx) => {
      lines.push(
        `  ${idx + 1}. ${b.label} — ${formatNum(b.chars)} chars (~${formatNum(b.estTokens)} tokens) [${b.source}:${b.line}]`
      );
    });
  }

  lines.push("", "Recommendations:");
  for (const rec of recommendations) {
    lines.push(`  * ${rec}`);
  }

  process.stdout.write(lines.join("\n") + "\n");
}

try {
  main();
} catch (err) {
  if (process.argv.includes("--json")) {
    process.stdout.write(JSON.stringify({ error: err.message, files: [] }, null, 2) + "\n");
  } else {
    process.stderr.write(`[token-audit] ${err.message}\n`);
  }
  process.exitCode = 1;
}
