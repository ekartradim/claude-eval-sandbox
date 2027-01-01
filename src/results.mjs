// The results file: one TSV row per run, appended and never rewritten, so it can live in git next to
// the skill and show which revision of it a verdict belongs to.

import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

const COLUMNS = [
  "date",
  "sha",
  "dirty",
  "model",
  "category",
  "eval",
  "verdict",
  "seconds",
  "cost_usd",
  "failed_check",
];
const NAME_WIDTH = 34;

// Text a session wrote can hold escape sequences that retitle, clear or rewrite the terminal.
export const printable = (text) =>
  String(text).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");

export function appendResult(file, row) {
  if (!existsSync(file)) writeFileSync(file, `${COLUMNS.join("\t")}\n`);
  appendFileSync(
    file,
    `${COLUMNS.map((column) => printable(row[column])).join("\t")}\n`,
  );
}

// Counts per case for the skill revision and model of the newest row. No percentages: a handful of
// runs can show that a case got worse, not what its pass rate is.
export function reportLines(file) {
  if (!existsSync(file)) throw new Error(`no results yet: ${file}`);
  const rows = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => {
      const cells = line.split("\t");
      return Object.fromEntries(
        COLUMNS.map((column, index) => [column, printable(cells[index] ?? "")]),
      );
    });
  const newest = rows.at(-1);
  if (!newest) throw new Error(`no rows in ${file}`);
  const current = rows.filter(
    (row) =>
      row.sha === newest.sha &&
      row.dirty === newest.dirty &&
      row.model === newest.model,
  );
  const dollars = current
    .reduce((sum, row) => sum + Number(row.cost_usd), 0)
    .toFixed(2);
  const lines = [
    `${newest.sha}${newest.dirty === "yes" ? " (dirty)" : ""}  ${newest.model}  ${current.length} runs  $${dollars}`,
  ];
  for (const category of new Set(current.map((row) => row.category))) {
    lines.push(category);
    const inCategory = current.filter((row) => row.category === category);
    for (const name of new Set(inCategory.map((row) => row.eval))) {
      const runs = inCategory.filter((row) => row.eval === name);
      const count = (verdict) =>
        runs.filter((row) => row.verdict === verdict).length;
      const notes = [
        count("inconclusive") ? `${count("inconclusive")} inconclusive` : "",
        count("fail")
          ? `FAIL: ${runs.find((row) => row.verdict === "fail").failed_check}`
          : "",
      ]
        .filter(Boolean)
        .join("  ");
      lines.push(
        `  ${name.padEnd(NAME_WIDTH)} ${count("pass")}/${runs.length}  ${notes}`.trimEnd(),
      );
    }
  }
  return lines;
}
