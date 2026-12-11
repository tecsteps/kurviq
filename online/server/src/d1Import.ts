// The one-time copy of the Worker's D1 database (kurviq-feedback) into
// Postgres (phase 6): `node server.mjs --import-d1 <file>` with the JSON that
// online/d1-export.mjs wrote ({ feedback, contact_messages, pub_links,
// stats_hourly, stats_daily }: arrays of rows as D1 has them).
//
// Idempotent: feedback and contact messages keep their ids, then the
// sequences move past the highest id; a row whose id is taken here by a
// different row (the server stored messages before the import: run it on a
// frozen D1 before the switch, docs/server/RUNBOOK.md) gets a new id and is
// reported; a row that is here already (same time and content) is left alone;
// short links keep their names (a name or a file already linked here is left
// alone), statistics rows are never added twice (a row of an hour / day that
// is here already is left alone: the server's own counts win). Running it
// again copies nothing new. D1 is only read, and stays as it is (read-only
// for 30 days, never deleted by this).

import { readFileSync } from "node:fs";

import type postgres from "postgres";

import type { Sql } from "./db";

type Row = Record<string, unknown>;

export type D1Export = {
  feedback?: Row[];
  contact_messages?: Row[];
  pub_links?: Row[];
  stats_hourly?: Row[];
  stats_daily?: Row[];
};

/** per table: rows in the export, rows copied; rows that got a new number (theirs was taken here) as { from, to } */
export type ImportReport = Record<keyof Required<D1Export>, { rows: number; copied: number; renumbered?: { from: number; to: number }[] }>;

const text = (value: unknown) => (value === null || value === undefined ? null : String(value)); // NOSONAR S6551: D1 values are strings or numbers
const required = (value: unknown) => text(value) ?? "";
const int = (value: unknown) => {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : 0;
};
/** D1's ISO time text as a time (a value that isn't one: now, so the row still counts for the retention) */
const time = (value: unknown) => {
  const at = Date.parse(String(value ?? "")); // NOSONAR S6551: D1 stores times as ISO text
  return new Date(Number.isNaN(at) ? Date.now() : at);
};

const rowsOf = (data: D1Export, table: keyof D1Export) => (Array.isArray(data[table]) ? data[table] : []);

type Tx = postgres.TransactionSql<{}>;

/** a table whose rows have numbers (feedback, contact messages): its columns (D1 and Postgres name them alike), their values, and what makes two rows the same */
type Numbered = { table: "feedback" | "contact_messages"; columns: string[]; values: (row: Row) => unknown[]; same: string[] };

const FEEDBACK: Numbered = {
  table: "feedback",
  columns: ["created_at", "kind", "title", "text", "scene", "source", "sender", "status", "note"],
  values: (row) => [time(row.created_at), required(row.kind), required(row.title), required(row.text), text(row.scene), required(row.source), required(row.sender), text(row.status) ?? "new", text(row.note)],
  // (status, note and sender change after a report was sent)
  same: ["created_at", "kind", "title", "text", "source"],
};

const CONTACT: Numbered = {
  table: "contact_messages",
  columns: ["created_at", "name", "email", "message", "sender", "emailed", "status"],
  values: (row) => [time(row.created_at), text(row.name), required(row.email), required(row.message), required(row.sender), int(row.emailed), text(row.status) ?? "new"],
  same: ["created_at", "email", "message"],
};

/** "$1, $2, …" from `first` on */
const marksFrom = (count: number, first: number) => Array.from({ length: count }, (_, i) => "$" + String(i + first)).join(", ");

/**
 * Rows keep their numbers; a number taken here by another row (the server
 * took messages before the import: D1 wasn't frozen) gets a new one, and the
 * move is reported. A row that is here already, under any number, is never
 * copied twice (an import run again copies nothing).
 */
const copyNumbered = async (tx: Tx, rows: Row[], spec: Numbered) => {
  const list = spec.columns.join(", ");
  const sameAs = spec.same.map((column, i) => column + " is not distinct from $" + String(i + 1)).join(" and ");
  let copied = 0;
  const taken: Row[] = [];
  for (const row of rows) {
    const done = await tx.unsafe(`insert into ${spec.table} (id, ${list}) values (${marksFrom(spec.columns.length + 1, 1)}) on conflict (id) do nothing`, [int(row.id), ...spec.values(row)] as never[]); // NOSONAR S9382: one transaction, rows in order
    if (done.count) {
      copied += done.count;
    } else {
      taken.push(row);
    }
  }
  await tx.unsafe(`select setval(pg_get_serial_sequence('${spec.table}', 'id'), greatest((select coalesce(max(id), 0) from ${spec.table}), 1))`);
  const renumbered: { from: number; to: number }[] = [];
  for (const row of taken) {
    const values = spec.values(row) as never[];
    const compared = spec.same.map((column) => values[spec.columns.indexOf(column)]);
    const [here] = await tx.unsafe(`select id from ${spec.table} where ${sameAs} limit 1`, compared); // NOSONAR S9382: one transaction, rows in order
    if (here) {
      continue; // the same row (copied before, under its number or a new one)
    }
    const [made] = await tx.unsafe(`insert into ${spec.table} (${list}) values (${marksFrom(spec.columns.length, 1)}) returning id`, values); // NOSONAR S9382: one transaction, rows in order
    renumbered.push({ from: int(row.id), to: Number(made.id) });
    copied++;
  }
  if (renumbered.length) {
    console.warn(`[import-d1] ${spec.table}: ${renumbered.length} row(s) got a new number (theirs was taken here): ${JSON.stringify(renumbered)}`);
  }
  return { rows: rows.length, copied, ...(renumbered.length ? { renumbered } : {}) };
};

/** a short link, unless its name is taken: the rows copied (0 or 1) */
const copyPubLink = async (tx: Tx, row: Row) =>
  (
    await tx`
      insert into pub_links (name, file_id, created_at) values (${required(row.name)}, ${required(row.file_id)}, ${time(row.created_at)})
      on conflict do nothing`
  ).count;

/** a statistics row, unless its key is there: the rows copied (0 or 1) */
const copyStat = async (tx: Tx, table: "stats_hourly" | "stats_daily", column: "hour" | "day", row: Row) =>
  (
    await tx.unsafe(`insert into ${table} (${column}, metric, dim, value) values ($1, $2, $3, $4) on conflict do nothing`, [
      required(row[column]),
      required(row.metric),
      required(row.dim),
      int(row.value),
    ])
  ).count;

/** copy the rows; what was there and what was copied, per table */
export const importD1 = (sql: Sql, data: D1Export): Promise<ImportReport> =>
  sql.begin(async (tx) => {
    const report = {} as ImportReport;
    const note = (table: keyof D1Export, rows: Row[], copied: number) => {
      report[table] = { rows: rows.length, copied };
    };

    const feedback = rowsOf(data, "feedback").filter((row) => int(row.id) > 0);
    report.feedback = await copyNumbered(tx, feedback, FEEDBACK);
    const contact = rowsOf(data, "contact_messages").filter((row) => int(row.id) > 0);
    report.contact_messages = await copyNumbered(tx, contact, CONTACT);

    const links = rowsOf(data, "pub_links").filter((row) => row.name && row.file_id);
    let copied = 0;
    for (const row of links) {
      copied += await copyPubLink(tx, row); // NOSONAR S9382: one transaction, rows in order
    }
    note("pub_links", links, copied);

    for (const [table, column] of [
      ["stats_hourly", "hour"],
      ["stats_daily", "day"],
    ] as const) {
      const rows = rowsOf(data, table).filter((row) => row[column] && row.metric && row.dim);
      copied = 0;
      for (const row of rows) {
        copied += await copyStat(tx, table, column, row); // NOSONAR S9382: one transaction, rows in order
      }
      note(table, rows, copied);
    }
    return report;
  });

/** the CLI: read the export file, copy, print what was done */
export const importD1Cli = async (sql: Sql, argv: string[]) => {
  const file = argv[argv.indexOf("--import-d1") + 1];
  if (!file || file.startsWith("--")) {
    console.error("[import-d1] usage: node server.mjs --import-d1 <export.json>");
    return 2;
  }
  const report = await importD1(sql, JSON.parse(readFileSync(file, "utf8")) as D1Export);
  console.log(`[import-d1] ${JSON.stringify(report)}`);
  return 0;
};
