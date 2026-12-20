#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ANSI_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;
const FAILURE_RE =
  /\b(FAIL|FAILED|ERROR|AssertionError|Expected|Received|Traceback|panicked at|fatal:|Unhandled|TypeError|ReferenceError|SyntaxError|RangeError)\b|Error:|error TS\d+|error\[E\d+\]|✗|✕|×\s+/;
const NODE_MODULES_FRAME_RE = /^\s*at\s+.*(?:node_modules[/\\]|node:internal\/)/;
const PROGRESS_NOISE_RE = /^\s*(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏|/\\-]+\s*$|\d+%\s*$|[.=]+\s*$)/;

function printUsage() {
  process.stderr.write(
    "Usage: node run-lean.mjs [--max-lines 60] [--] <command...>\n"
  );
}

function quoteWinArg(arg) {
  if (arg === "") return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

function parseArgs(argv) {
  let maxLines = 60;
  let i = 0;

  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--") {
      i += 1;
      break;
    }
    if (arg === "-h" || arg === "--help") {
      printUsage();
      process.exit(0);
    }
    if (arg === "--max-lines" || arg.startsWith("--max-lines=")) {
      const value = arg === "--max-lines" ? argv[++i] : arg.slice("--max-lines=".length);
      const next = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(next) || next < 10) {
        process.stderr.write("[run-lean] --max-lines must be an integer >= 10\n");
        process.exit(2);
      }
      maxLines = next;
      i += 1;
      continue;
    }
    break;
  }

  const cmdParts = argv.slice(i);
  if (cmdParts.length === 0) {
    printUsage();
    process.exit(2);
  }

  return { maxLines, cmdParts };
}

function cleanLines(rawText) {
  const stripped = rawText.replace(ANSI_RE, "");
  const rawLines = stripped.split(/\r?\n/).map((line) => {
    const parts = line.split("\r");
    return parts[parts.length - 1].replace(/\s+$/, "");
  });

  const collapsed = [];
  for (const line of rawLines) {
    if (collapsed.length > 0 && collapsed[collapsed.length - 1].text === line) {
      collapsed[collapsed.length - 1].count += 1;
    } else {
      collapsed.push({ text: line, count: 1 });
    }
  }

  return collapsed.map((item) =>
    item.count > 1 && item.text.length > 0 ? `${item.text} [x${item.count}]` : item.text
  );
}

function extractFailureLines(lines, budget) {
  const filtered = lines.filter((line) => !NODE_MODULES_FRAME_RE.test(line));
  const selectedIndices = new Set();

  for (let idx = 0; idx < filtered.length; idx += 1) {
    if (FAILURE_RE.test(filtered[idx])) {
      const start = Math.max(0, idx - 1);
      const end = Math.min(filtered.length - 1, idx + 4);
      for (let j = start; j <= end; j += 1) {
        selectedIndices.add(j);
      }
    }
  }

  let picked;
  if (selectedIndices.size > 0) {
    picked = Array.from(selectedIndices)
      .sort((a, b) => a - b)
      .map((idx) => filtered[idx])
      .filter((line) => line.trim().length > 0);
  } else {
    picked = filtered.filter((line) => line.trim().length > 0).slice(-budget);
  }

  if (picked.length > budget) {
    const headCount = Math.ceil(budget * 0.7);
    const tailCount = Math.max(1, budget - headCount - 1);
    const omitted = picked.length - headCount - tailCount;
    return [
      ...picked.slice(0, headCount),
      `... (${omitted} lines omitted — inspect full log for details) ...`,
      ...picked.slice(-tailCount)
    ];
  }

  return picked;
}

const { maxLines, cmdParts } = parseArgs(process.argv.slice(2));
const rawCmdDisplay = cmdParts.join(" ").replace(/\s+/g, " ");
const cmdDisplay =
  rawCmdDisplay.length > 100 ? rawCmdDisplay.slice(0, 97) + "..." : rawCmdDisplay;
const startMs = Date.now();
const chunks = [];

let child;
if (cmdParts.length === 1) {
  child = spawn(cmdParts[0], { stdio: ["inherit", "pipe", "pipe"], shell: true });
} else if (process.platform === "win32") {
  const winCmd = cmdParts.map(quoteWinArg).join(" ");
  child = spawn(winCmd, { stdio: ["inherit", "pipe", "pipe"], shell: true });
} else {
  child = spawn(cmdParts[0], cmdParts.slice(1), {
    stdio: ["inherit", "pipe", "pipe"],
    shell: false
  });
}

child.stdout.on("data", (chunk) => chunks.push(chunk));
child.stderr.on("data", (chunk) => chunks.push(chunk));

child.on("error", (err) => {
  process.stderr.write(`[run-lean] Failed to spawn "${cmdParts[0]}": ${err.message}\n`);
  process.exit(127);
});

child.on("close", (code, signal) => {
  const durationMs = Date.now() - startMs;
  const rawOutput = Buffer.concat(chunks);
  const fullOutput = rawOutput.toString("utf8");
  const logPath = path.join(os.tmpdir(), `run-lean-${Date.now()}-${process.pid}.log`);
  const totalRawLines = fullOutput.split("\n").length - (fullOutput.endsWith("\n") || !fullOutput ? 1 : 0);
  let logStatus;

  try {
    writeFileSync(logPath, rawOutput, { flag: "wx", mode: 0o600 });
    logStatus = `[run-lean] Full log (${totalRawLines} lines): ${logPath}`;
  } catch (err) {
    logStatus = `[run-lean] Full log not saved (${err.code ?? "write failed"})`;
  }

  const cleaned = cleanLines(fullOutput);
  const exitCode = code ?? (signal ? 128 + (os.constants.signals[signal] ?? 0) : 1);
  process.exitCode = exitCode;
  const bodyBudget = maxLines - 2;

  if (exitCode === 0) {
    const meaningful = cleaned.filter(
      (line) => line.trim().length > 0 && !PROGRESS_NOISE_RE.test(line) && !NODE_MODULES_FRAME_RE.test(line)
    );
    const tail = meaningful.slice(-Math.min(12, bodyBudget));
    const out = [
      `[run-lean] OK (exit 0, ${durationMs}ms) — ${cmdDisplay}`,
      ...tail,
      logStatus
    ];
    process.stdout.write(out.join("\n") + "\n");
    return;
  }

  const failureBody = extractFailureLines(cleaned, bodyBudget);
  const out = [
    `[run-lean] FAILED (exit ${exitCode}, ${signal ? `${signal}, ` : ""}${durationMs}ms) — ${cmdDisplay}`,
    ...failureBody,
    logStatus
  ];
  process.stdout.write(out.join("\n") + "\n");
});
