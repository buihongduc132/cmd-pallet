/**
 * cmd-pallet — low-RAM SQLite FTS5 disk index with atomic swap & fuzzy fallback
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { grokCommandName } from "./naming.ts";
import {
  dedupeQueryTokens,
  fuzzyRankMulti,
  fuzzyScore,
  MAX_FUZZY_QUERY_LENGTH,
  MAX_FUZZY_RAW_LENGTH,
  MAX_FUZZY_TOKEN_LENGTH,
  MAX_FUZZY_TOKENS,
  type FuzzyField,
} from "./fuzzy.ts";
import { readCommandBody } from "./git-sync.ts";
import type { IndexedCommandMeta } from "./types.ts";

const FTS5_OPERATORS = new Set(["AND", "OR", "NOT", "NEAR"]);

export function sanitizeFtsQuery(query: string): string {
  if (typeof query !== "string") return "";
  const raw = query.slice(0, MAX_FUZZY_RAW_LENGTH).trim();
  if (!raw) return "";

  const parts = raw.split(/[^\p{L}\p{N}]+/u);
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const t = parts[i].trim().slice(0, MAX_FUZZY_TOKEN_LENGTH);
    if (!t || FTS5_OPERATORS.has(t)) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(t);
    if (tokens.length >= MAX_FUZZY_TOKENS) break;
  }

  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" ");
}

export interface BuildFtsIndexOptions {
  repoDir: string;
  cacheDir: string;
  sha: string;
  commands: IndexedCommandMeta[];
}

export function buildFtsIndex(opts: BuildFtsIndexOptions): string {
  mkdirSync(opts.cacheDir, { recursive: true });
  const safeSha = opts.sha.replace(/[^a-zA-Z0-9_-]/g, "") || "unknown";
  const tempPath = join(opts.cacheDir, `index.${safeSha}.db`);
  const finalPath = join(opts.cacheDir, "index.db");

  if (existsSync(tempPath)) {
    rmSync(tempPath, { force: true });
  }

  const writer = new DatabaseSync(tempPath);
  let closed = false;
  try {
    writer.exec("PRAGMA journal_mode = DELETE; PRAGMA cache_size = -512;");
    writer.exec(`
      CREATE TABLE index_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE commands_meta (
        name TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        argument_hint TEXT NOT NULL,
        family TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        format TEXT NOT NULL,
        sha TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE commands_fts USING fts5(
        name,
        description,
        argument_hint,
        family,
        body,
        tokenize='unicode61'
      );
    `);

    writer
      .prepare("INSERT INTO index_meta (key, value) VALUES ('sha', ?)")
      .run(opts.sha);

    const insertMeta = writer.prepare(
      `INSERT INTO commands_meta (name, description, argument_hint, family, rel_path, format, sha)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const insertFts = writer.prepare(
      `INSERT INTO commands_fts (name, description, argument_hint, family, body)
       VALUES (?, ?, ?, ?, ?)`
    );

    writer.exec("BEGIN;");
    try {
      for (const cmd of opts.commands) {
        const body = readCommandBody(opts.repoDir, cmd.relPath);
        insertMeta.run(
          cmd.name,
          cmd.description || "",
          cmd.argumentHint || "",
          cmd.family || "",
          cmd.relPath,
          cmd.format || "md",
          opts.sha || cmd.sha
        );
        insertFts.run(
          cmd.name,
          cmd.description || "",
          cmd.argumentHint || "",
          cmd.family || "",
          body
        );
      }
      writer.exec("COMMIT;");
    } catch (err) {
      try {
        writer.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      throw err;
    }

    writer.exec("PRAGMA optimize;");
    writer.close();
    closed = true;

    renameSync(tempPath, finalPath);

    // Unlink any stale index.<oldSha>.db files
    for (const entry of readdirSync(opts.cacheDir)) {
      if (
        entry !== "index.db" &&
        /^index\..+\.db(?:-(?:wal|shm|journal))?$/.test(entry)
      ) {
        rmSync(join(opts.cacheDir, entry), { force: true });
      }
    }

    return finalPath;
  } catch (err) {
    if (!closed) {
      try {
        writer.close();
      } catch {
        // ignore close error
      }
    }
    rmSync(tempPath, { force: true });
    throw err;
  }
}

export interface IndexPragmas {
  journalMode: string;
  queryOnly: number;
  cacheSize: number;
  mmapSize: number;
}

const META_FIELDS: FuzzyField<IndexedCommandMeta>[] = [
  { text: (c) => c.name || "", weight: 3 },
  { text: (c) => c.description || "", weight: 2 },
  { text: (c) => c.family || "", weight: 1 },
];

export class FtsCommandIndex {
  private readonly db: DatabaseSync;
  private readonly repoDir: string;
  private readonly meta: IndexedCommandMeta[];
  private readonly byName: Map<string, IndexedCommandMeta>;
  private readonly indexSha: string;
  private closed = false;

  private constructor(
    db: DatabaseSync,
    repoDir: string,
    meta: IndexedCommandMeta[],
    indexSha: string
  ) {
    this.db = db;
    this.repoDir = repoDir;
    this.meta = meta;
    this.byName = new Map();
    for (const item of meta) {
      this.byName.set(item.name.toLowerCase(), item);
    }
    this.indexSha = indexSha;
  }

  static open(indexDbPath: string, repoDir: string): FtsCommandIndex {
    const db = new DatabaseSync(indexDbPath, { readOnly: true });
    try {
      db.exec("PRAGMA query_only = ON; PRAGMA cache_size = -512; PRAGMA mmap_size = 0;");

      const rows = db
        .prepare(
          `SELECT name, description, argument_hint, family, rel_path, format, sha
           FROM commands_meta
           ORDER BY name ASC`
        )
        .all() as Array<{
        name: string;
        description: string;
        argument_hint: string;
        family: string;
        rel_path: string;
        format: string;
        sha: string;
      }>;

      const meta: IndexedCommandMeta[] = rows.map((r) => ({
        name: r.name,
        description: r.description,
        argumentHint: r.argument_hint || undefined,
        family: r.family || undefined,
        relPath: r.rel_path,
        format: r.format === "headerless" ? "headerless" : "md",
        sha: r.sha,
      }));

      let indexSha = meta[0]?.sha || "";
      if (!indexSha) {
        try {
          const shaRow = db
            .prepare("SELECT value FROM index_meta WHERE key = 'sha'")
            .get() as { value?: string } | undefined;
          if (shaRow?.value) indexSha = shaRow.value;
        } catch {
          // index_meta optional
        }
      }

      return new FtsCommandIndex(db, repoDir, meta, indexSha);
    } catch (err) {
      try {
        db.close();
      } catch {
        // ignore close error
      }
      throw err;
    }
  }

  getPragmas(): IndexPragmas {
    const jm = this.db.prepare("PRAGMA journal_mode").get() as
      | { journal_mode?: string }
      | undefined;
    const qo = this.db.prepare("PRAGMA query_only").get() as
      | { query_only?: number }
      | undefined;
    const cs = this.db.prepare("PRAGMA cache_size").get() as
      | { cache_size?: number }
      | undefined;
    const ms = this.db.prepare("PRAGMA mmap_size").get() as
      | { mmap_size?: number }
      | undefined;

    return {
      journalMode: String(jm?.journal_mode ?? ""),
      queryOnly: Number(qo?.query_only ?? 0),
      cacheSize: Number(cs?.cache_size ?? 0),
      mmapSize: Number(ms?.mmap_size ?? 0),
    };
  }

  list(): IndexedCommandMeta[] {
    return this.meta;
  }

  metaCount(): number {
    return this.meta.length;
  }

  sha(): string {
    return this.indexSha;
  }

  search(query: string, limit = 50): IndexedCommandMeta[] {
    const safeLimit =
      Number.isFinite(limit) && limit > 0
        ? Math.min(Math.floor(limit), 5000)
        : limit <= 0
          ? 0
          : 50;
    if (safeLimit === 0) return [];

    const q = typeof query === "string" ? query.slice(0, MAX_FUZZY_RAW_LENGTH).trim() : "";
    if (!q) {
      return this.meta.slice(0, safeLimit);
    }

    const results: IndexedCommandMeta[] = [];
    const seen = new Set<string>();

    const ftsQuery = sanitizeFtsQuery(q);
    if (ftsQuery && !this.closed) {
      try {
        const rows = this.db
          .prepare(
            `SELECT name FROM commands_fts
             WHERE commands_fts MATCH ?
             ORDER BY bm25(commands_fts, 3.0, 2.0, 1.5, 1.0, 1.0)
             LIMIT ?`
          )
          .all(ftsQuery, safeLimit) as Array<{ name: string }>;

        for (const row of rows) {
          const hit = this.byName.get(row.name.toLowerCase());
          if (hit && !seen.has(hit.name)) {
            seen.add(hit.name);
            results.push(hit);
          }
        }
      } catch {
        // fall through to fuzzy fallback
      }
    }

    if (results.length < safeLimit) {
      const fuzzyHits = this.fuzzyFallback(q);
      for (const hit of fuzzyHits) {
        if (!seen.has(hit.name)) {
          seen.add(hit.name);
          results.push(hit);
          if (results.length >= safeLimit) break;
        }
      }
    }

    return results.slice(0, safeLimit);
  }

  private fuzzyFallback(query: string): IndexedCommandMeta[] {
    const tokens = dedupeQueryTokens(query);
    if (tokens.length === 0) return [];

    const directQuery = tokens.join(" ").slice(0, MAX_FUZZY_QUERY_LENGTH);
    const direct = fuzzyRankMulti(directQuery, this.meta, META_FIELDS);
    if (tokens.length <= 1) {
      const out: IndexedCommandMeta[] = new Array(direct.length);
      for (let i = 0; i < direct.length; i++) out[i] = direct[i].item;
      return out;
    }

    const directMap =
      direct.length > 0 ? new Map<IndexedCommandMeta, number>() : null;
    if (directMap) {
      for (let i = 0; i < direct.length; i++) {
        directMap.set(direct[i].item, direct[i].score);
      }
    }

    const scored: Array<{ item: IndexedCommandMeta; score: number }> = [];
    for (let i = 0; i < this.meta.length; i++) {
      const item = this.meta[i];
      let sum = 0;
      let allMatch = true;
      for (let ti = 0; ti < tokens.length; ti++) {
        const tok = tokens[ti];
        const sName = fuzzyScore(tok, item.name) * 3;
        const sDesc = fuzzyScore(tok, item.description) * 2;
        const sFam = item.family ? fuzzyScore(tok, item.family) : 0;
        let best = sName > sDesc ? sName : sDesc;
        if (sFam > best) best = sFam;
        if (best === 0) {
          allMatch = false;
          break;
        }
        sum += best;
      }
      const dScore = directMap ? (directMap.get(item) ?? 0) : 0;
      const score = allMatch ? (dScore > sum ? dScore : sum) : dScore;
      if (score > 0) {
        scored.push({ item, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const out: IndexedCommandMeta[] = new Array(scored.length);
    for (let i = 0; i < scored.length; i++) out[i] = scored[i].item;
    return out;
  }

  get(name: string): (IndexedCommandMeta & { body: string }) | undefined {
    const raw = (typeof name === "string" ? name : "").replace(/^\/+/, "").trim();
    if (!raw) return undefined;
    if (raw.includes("..") || raw.includes("/") || raw.includes("\\")) {
      return undefined;
    }

    const qLower = raw.toLowerCase();
    const qUnderToDash = raw.replace(/__/g, "-").toLowerCase();
    const qDashed = grokCommandName(raw);

    let match = this.byName.get(qLower);
    if (!match) {
      match = this.meta.find((m) => {
        const mLower = m.name.toLowerCase();
        const mUnderToDash = m.name.replace(/__/g, "-").toLowerCase();
        const mDashed = grokCommandName(m.name);
        return (
          mLower === qLower ||
          mUnderToDash === qUnderToDash ||
          mUnderToDash === qLower ||
          mLower === qUnderToDash ||
          (qDashed.length > 0 && mDashed === qDashed)
        );
      });
    }

    if (!match) return undefined;
    try {
      const body = readCommandBody(this.repoDir, match.relPath);
      return { ...match, body };
    } catch (err: any) {
      if (err?.code === "ENOENT" && !this.closed) {
        const row = this.db
          .prepare("SELECT body FROM commands_fts WHERE name = ? LIMIT 1")
          .get(match.name) as { body?: string } | undefined;
        if (row && typeof row.body === "string") {
          return { ...match, body: row.body };
        }
      }
      throw err;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
