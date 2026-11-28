#!/usr/bin/env node
// Renders examples/synthetic/demo.svg: an animated terminal recording of the offline demo.
// Every frame is real CLI output from a fresh run on synthetic data with the fixture provider.
// Usage: pnpm build && node scripts/render-demo-svg.mjs
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "apps/cli/dist/main.js");
if (!existsSync(cli)) { console.error("Run 'pnpm build' first."); process.exit(1); }
const work = mkdtempSync(path.join(tmpdir(), "loom-demo-svg-"));
const loom = (args) => execFileSync("node", [cli, "--dir", work, ...args], {
  encoding: "utf8", env: { ...process.env, NO_COLOR: "1", LOOM_ACTOR: "demo" },
});

const COLS = 104;
const MAX_LINES = 14;
const scenes = [];
// Keep the lines that tell the story, shorten long IDs and drop the temporary path.
// Keep head and tail: time-ordered IDs created together share a long prefix.
const short = (text) => text.replace(/\b[a-z]{3}_[0-9A-Za-z]{26}\b/g, (id) => `${id.slice(0, 8)}…${id.slice(-4)}`);
const tidy = (text) => short(text.replaceAll(work, "~/habit"))
  .split("\n").filter((line) => line.trim() !== "" && !line.trimStart().startsWith("note:"))
  .map((line) => (line.length > COLS ? `${line.slice(0, COLS - 1)}…` : line));
const show = (args, { label = args.join(" "), keep } = {}) => {
  const lines = tidy(loom(args));
  scenes.push({ command: `loom ${label}`, lines: (keep ? lines.filter(keep) : lines).slice(0, MAX_LINES) });
};

try {
  copyFileSync(path.join(root, "examples/synthetic/kickoff-conversation.json"), path.join(work, "kickoff-conversation.json"));
  copyFileSync(path.join(root, "examples/synthetic/fixtures/extraction.json"), path.join(work, "recorded.json"));
  loom(["init", "--project-id", "habit", "--name", "Habit tracker", "--provider", "fixture", "--fixture", "recorded.json"]);
  show(["ingest", path.join(work, "kickoff-conversation.json")], { label: "ingest kickoff-conversation.json" });
  show(["extract"]);
  show(["memory", "list", "--kind", "decisions"]);
  const decisions = JSON.parse(loom(["memory", "list", "--kind", "decisions", "--json"])).data.decisions;
  const confirmed = decisions.find((d) => d.status === "confirmed")?.id;
  if (confirmed === undefined) throw new Error("the fixture produced no confirmed decision");
  show(["memory", "show", confirmed], { label: `memory show ${short(confirmed)}` });
  loom(["assess", "--pack", "mobile-release"]);
  for (const [q, a] of [["platforms", "both"], ["accounts", "no"], ["purchases", "no"], ["ads", "no"], ["children", "no"],
    ["personal-data", "yes"], ["remote-data", "no"], ["offline", "yes"], ["notifications", "yes"]]) loom(["answer", q, a]);
  loom(["revision", "set", "build-41"]);
  show(["evidence", "add", "offline.core-flows", "--result", "passed", "--env", "emulator", "--description", "Pixel emulator"],
    { label: 'evidence add offline.core-flows --result passed --env emulator --description "Pixel emulator"' });
  show(["evidence", "add", "offline.core-flows", "--result", "passed", "--env", "physical-device", "--description", "Pixel 8"],
    { label: 'evidence add offline.core-flows --result passed --env physical-device --description "Pixel 8"' });
  loom(["waive", "store.assets", "--reason", "Internal test build"]);
  show(["report"], { keep: (line) => !/^\s+- (onboarding|notifications|accessibility|errors)/.test(line) });
} finally {
  rmSync(work, { recursive: true, force: true });
}

const FONT = 13, LINE = 19, PAD = 18, CHAR = 7.83, BAR = 30;
const width = Math.ceil(PAD * 2 + COLS * CHAR);
const height = BAR + PAD * 2 + LINE * (MAX_LINES + 1);
const TYPE_MS = 28, HOLD_MS = 2600, PAUSE_MS = 400;
// Longer output gets a little more reading time.
const timing = scenes.map((s) => s.command.length * TYPE_MS + PAUSE_MS + HOLD_MS + s.lines.length * 60);
const total = timing.reduce((a, b) => a + b, 0);
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pct = (ms) => `${((ms / total) * 100).toFixed(3)}%`;
const colour = (line) => /✓|passed on physical|verification passed|confirmed/.test(line) ? "ok"
  : /^\s*!|NOT-READY|does not satisfy|proposed|waived/.test(line) ? "warn" : /←|“/.test(line) ? "dim" : "";

let css = "", body = "", start = 0;
scenes.forEach((scene, i) => {
  const typed = scene.command.length * TYPE_MS, end = start + timing[i];
  const textW = (scene.command.length + 2) * CHAR;
  css += `@keyframes s${i}{0%,${pct(start)}{opacity:0}${pct(start + 1)},${pct(end - 1)}{opacity:1}${pct(end)},100%{opacity:0}}`;
  css += `@keyframes t${i}{0%,${pct(start)}{transform:translateX(0)}${pct(start + typed)},100%{transform:translateX(${textW.toFixed(1)}px)}}`;
  css += `@keyframes o${i}{0%,${pct(start + typed + PAUSE_MS)}{opacity:0}${pct(start + typed + PAUSE_MS + 1)},100%{opacity:1}}`;
  css += `.s${i}{animation:s${i} ${total}ms linear infinite}`;
  css += `.t${i}{animation:t${i} ${total}ms steps(${scene.command.length}) infinite}`;
  css += `.o${i}{animation:o${i} ${total}ms linear infinite}`;
  const y0 = BAR + PAD + FONT;
  body += `<g class="s${i}"><text x="${PAD}" y="${y0}"><tspan class="p">$ </tspan>${esc(scene.command)}</text>`;
  body += `<rect class="t${i}" x="${PAD}" y="${y0 - FONT}" width="${textW.toFixed(1)}" height="${LINE}" fill="#0d1117"/>`;
  body += `<g class="o${i}">${scene.lines.map((line, n) => `<text x="${PAD}" y="${y0 + LINE * (n + 1)}" class="${colour(line)}" xml:space="preserve">${esc(line)}</text>`).join("")}</g></g>`;
  start = end;
});

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Terminal recording of the Context Loom offline demo">
<style>text{font:${FONT}px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;fill:#e6edf3;white-space:pre}.p,.ok{fill:#7ee787}.warn{fill:#f0b72f}.dim{fill:#9da7b3}${css}</style>
<rect width="${width}" height="${height}" rx="8" fill="#0d1117"/><rect width="${width}" height="${BAR}" rx="8" fill="#161b22"/><rect y="${BAR - 8}" width="${width}" height="8" fill="#161b22"/>
<circle cx="18" cy="15" r="5.5" fill="#ff5f57"/><circle cx="36" cy="15" r="5.5" fill="#febc2e"/><circle cx="54" cy="15" r="5.5" fill="#28c840"/>
<text x="${width / 2}" y="19" text-anchor="middle" class="dim">loom — offline demo, synthetic data</text>
${body}
</svg>
`;
const out = path.join(root, "examples/synthetic/demo.svg");
writeFileSync(out, svg);
console.log(`${path.relative(root, out)}: ${scenes.length} scenes, ${(total / 1000).toFixed(1)}s loop`);
