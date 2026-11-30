/**
 * cmd-pallet — fuzzy matching and multi-field ranking
 */

import type { ExternalCommand } from "./types.ts";

export interface FuzzyScoreOptions {
  boundaryBonus?: number;
  consecutiveBonus?: number;
  leadingBonus?: number;
}

export interface FuzzyField<T> {
  text: (item: T) => string;
  weight: number;
}

export interface FuzzyRankResult<T> {
  item: T;
  score: number;
}

const DEFAULTS = {
  boundaryBonus: 4,
  consecutiveBonus: 12,
  leadingBonus: 8,
};

function isSeparatorCode(code: number): boolean {
  return (
    code === 47 || // /
    code === 95 || // _
    code === 45 || // -
    code === 46 || // .
    code === 32 || // space
    code === 58 || // :
    code === 64 // @
  );
}

function isBoundaryAt(original: string, ci: number): boolean {
  if (ci === 0) return true;
  const prev = original.charCodeAt(ci - 1);
  if (isSeparatorCode(prev)) return true;
  const curr = original.charCodeAt(ci);
  return prev >= 97 && prev <= 122 && curr >= 65 && curr <= 90;
}

function toLowerAsciiCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

export const MAX_FUZZY_RAW_LENGTH = 8192;
export const MAX_FUZZY_QUERY_LENGTH = 512;
export const MAX_FUZZY_TOKENS = 24;
export const MAX_FUZZY_TOKEN_LENGTH = 128;

export function dedupeQueryTokens(
  raw: string,
  maxTokens = MAX_FUZZY_TOKENS
): string[] {
  if (typeof raw !== "string") return [];
  const bounded = raw.slice(0, MAX_FUZZY_RAW_LENGTH).trim();
  if (!bounded) return [];

  const parts = bounded.split(/\s+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const tok = parts[i].slice(0, MAX_FUZZY_TOKEN_LENGTH);
    if (!tok) continue;
    const key = tok.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tok);
    if (out.length >= maxTokens) break;
  }
  return out;
}

export function fuzzyScore(
  query: string,
  candidate: string,
  opts?: FuzzyScoreOptions
): number {
  const qStr = typeof query === "string" ? query : "";
  if (!qStr) return 1;
  const cStr = typeof candidate === "string" ? candidate : "";
  const qLen = qStr.length;
  const cLen = cStr.length;
  if (qLen > cLen) return 0;

  const boundaryBonus = opts?.boundaryBonus ?? DEFAULTS.boundaryBonus;
  const consecutiveBonus = opts?.consecutiveBonus ?? DEFAULTS.consecutiveBonus;
  const leadingBonus = opts?.leadingBonus ?? DEFAULTS.leadingBonus;

  let score = 0;
  let qi = 0;
  let lastMatchIdx = -2;
  let matchedAny = false;
  let qRaw = qStr.charCodeAt(0);
  let qLower = toLowerAsciiCode(qRaw);

  for (let ci = 0; ci < cLen && qi < qLen; ci++) {
    const cRaw = cStr.charCodeAt(ci);
    const matches =
      cRaw < 128 && qRaw < 128
        ? toLowerAsciiCode(cRaw) === qLower
        : cStr[ci].toLowerCase() === qStr[qi].toLowerCase();
    if (!matches) continue;

    matchedAny = true;
    if (isBoundaryAt(cStr, ci)) score += boundaryBonus;
    if (ci === 0) score += leadingBonus;
    if (ci === lastMatchIdx + 1) score += consecutiveBonus;
    lastMatchIdx = ci;
    qi++;
    if (qi < qLen) {
      qRaw = qStr.charCodeAt(qi);
      qLower = toLowerAsciiCode(qRaw);
    }
  }

  if (!matchedAny || qi < qLen) return 0;
  return score;
}

export function fuzzyRankMulti<T>(
  query: string,
  items: T[],
  fields: FuzzyField<T>[],
  opts?: FuzzyScoreOptions
): FuzzyRankResult<T>[] {
  const scored: FuzzyRankResult<T>[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let best = 0;
    for (let fi = 0; fi < fields.length; fi++) {
      const field = fields[fi];
      const raw = fuzzyScore(query, field.text(item), opts);
      const weighted = raw * field.weight;
      if (weighted > best) best = weighted;
    }
    if (best > 0) {
      scored.push({ item, score: best });
    }
  }

  return scored.sort((a, b) => b.score - a.score);
}

const COMMAND_FIELDS: FuzzyField<ExternalCommand>[] = [
  { text: (c) => c.name || "", weight: 3 },
  { text: (c) => c.description || "", weight: 2 },
  { text: (c) => c.content || "", weight: 1 },
];

export function searchCommands(
  commands: ExternalCommand[],
  query: string
): ExternalCommand[] {
  const tokens = dedupeQueryTokens(query);
  if (tokens.length === 0) return commands;
  const directQuery = tokens.join(" ").slice(0, MAX_FUZZY_QUERY_LENGTH);
  const direct = fuzzyRankMulti(directQuery, commands, COMMAND_FIELDS);
  if (tokens.length <= 1) {
    const out: ExternalCommand[] = new Array(direct.length);
    for (let i = 0; i < direct.length; i++) out[i] = direct[i].item;
    return out;
  }
  const directScores = direct.length > 0 ? new Map<ExternalCommand, number>() : null;
  if (directScores) {
    for (let i = 0; i < direct.length; i++) {
      directScores.set(direct[i].item, direct[i].score);
    }
  }

  const scored: FuzzyRankResult<ExternalCommand>[] = [];
  for (let i = 0; i < commands.length; i++) {
    const item = commands[i];
    let tokenSum = 0;
    let allMatch = true;
    for (let ti = 0; ti < tokens.length; ti++) {
      const tok = tokens[ti];
      const sName = fuzzyScore(tok, item.name || "") * 3;
      const sDesc = fuzzyScore(tok, item.description || "") * 2;
      const sContent = fuzzyScore(tok, item.content || "");
      let best = sName > sDesc ? sName : sDesc;
      if (sContent > best) best = sContent;
      if (best === 0) {
        allMatch = false;
        break;
      }
      tokenSum += best;
    }
    const dScore = directScores ? (directScores.get(item) ?? 0) : 0;
    const score = allMatch ? (dScore > tokenSum ? dScore : tokenSum) : dScore;
    if (score > 0) {
      scored.push({ item, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const out: ExternalCommand[] = new Array(scored.length);
  for (let i = 0; i < scored.length; i++) out[i] = scored[i].item;
  return out;
}
