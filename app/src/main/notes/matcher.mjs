// @ts-check
import path from 'node:path';

/** @typedef {{raw:string,number:number,visible:boolean,heading?:string,date?:string|null}} Row */
const fields = ['Last updated', 'Current phase', 'Next action', 'Needs you', 'Open items', 'Blockers', 'Where things stand'];

/** @param {string} value */
export function leadingDate(value) {
  const date = value.trimStart().match(/^(\d{4}-\d{2}-\d{2})(?!\d)/)?.[1];
  if (!date) return null;
  const time = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date ? date : null;
}

/** @param {number} time */
export function localDate(time) {
  const date = new Date(time);
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
}

/** @param {string} raw */
function classify(raw) {
  const label = raw.toLowerCase().replace(/['’*_~`]/g, '').replace(/^\s*(?:[-+•]\s*)?(?:\(?\d+[.)-]?\s*)+/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (label === 'last updated') return 'Last updated';
  if (label === 'current phase') return 'Current phase';
  if ((/\bnext\b/.test(label) && /\b(actions?|steps?|sessions?)\b/.test(label)) || /\bstart here\b/.test(label)) return 'Next action';
  const alreadyDecided = /\b(decided|decisions (already )?made|do not reopen|dont reopen)\b/.test(label);
  if (!alreadyDecided && (/\bfor the user\b/.test(label) ||
    (/\b(open|needs|waiting|unanswered|hasnt answered)\b/.test(label) && /\b(user|connor|answers?|answered|answering)\b/.test(label)))) return 'Needs you';
  if (label === 'open' || /\bopen (threads|calls)\b/.test(label)) return 'Open items';
  if (/\bblockers?\b/.test(label)) return 'Blockers';
  if (/\b(where things (are|stand)|state)\b/.test(label)) return 'Where things stand';
}

/** @param {string} text */
function sourceLines(text) {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

// Annotate once so notes and history agree on fences, heading depth and original line numbers.
/** @param {string} text @returns {Row[]} */
export function annotate(text) {
  let fence = null;
  let datedDepth = 0;
  return sourceLines(text).map((raw, index) => {
    /** @type {Row} */
    const row = { raw, number: index + 1, visible: false };
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      return row;
    }
    if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      fence = marker[1];
      return row;
    }
    const heading = /^ {0,3}(#{1,6})(?:\s+(.*)|$)/.exec(raw);
    if (heading) {
      row.heading = heading[2] ?? '';
      const depth = heading[1].length;
      if (depth <= datedDepth) datedDepth = 0;
      const title = row.heading.replace(/^\s*[*_`]+/, '');
      row.date = leadingDate(title);
      if (!datedDepth && /^\s*\d{4}-\d{2}-\d{2}(?!\d)/.test(title)) datedDepth = depth;
    }
    row.visible = !datedDepth;
    return row;
  });
}

/** @param {string} raw */
function inlineEntry(raw) {
  const match = /^([^:]+):([*_]{1,3})?(.*)$/.exec(raw);
  if (match && !match[1].includes('|')) {
    const close = match[2] && match[1].includes(match[2]) ? match[2] : '';
    return { label: match[1] + ':' + close, value: raw.slice(match[1].length + 1 + close.length) };
  }
  // Split table cells only at unescaped delimiters outside inline code.
  if (raw.includes('|')) {
    const cells = raw.replace(/^\s*\|/, '').match(/(?:\\.|(`+).*?\1|[^|])+|\|/g) ?? [];
    if (cells[1] === '|') return { label: cells[0], value: cells[2] === '|' ? '' : (cells[2] ?? ''), table: true };
  }
  return null;
}

/** @param {Row[]} rows @returns {Record<string,{label:string,number:number,body:{number:number,raw:string}[]}[]>} */
export function entries(rows) {
  const result = Object.fromEntries(fields.map(field => [field, []]));
  const inline = rows.map(row => row.visible && row.heading === undefined ? inlineEntry(row.raw) : null);
  for (const [i, row] of rows.entries()) {
    if (!row.visible) continue;
    const heading = row.heading !== undefined;
    const entry = inline[i];
    if (!heading && !entry) continue;
    const field = classify(row.heading ?? entry?.label ?? '');
    if (!field || (heading && ['Last updated', 'Current phase'].includes(field))) continue;
    let body = [];
    if (heading) {
      for (let j = i + 1; j < rows.length && rows[j].heading === undefined; j++) {
        if (rows[j].visible) body.push(rows[j]);
      }
    } else if (entry?.value.trim()) {
      body.push({ number: row.number, raw: entry.value });
    } else if (entry && !entry.table) {
      for (let j = i + 1; j < rows.length && rows[j].visible && rows[j].heading === undefined &&
        rows[j].raw.trim() && !inline[j]; j++) body.push(rows[j]);
    }
    if (!body.some(line => line.raw.trim())) continue;
    if (['Last updated', 'Current phase', 'Next action'].includes(field) && result[field].length) continue;
    if (field === 'Next action') body = body.slice(0, 15);
    result[field].push({ label: entry?.label ?? row.raw, number: row.number, body });
  }
  return result;
}

/** @param {Row[]} rows */
export function* fileMentions(rows) {
  // Consume whole tokens (including URLs) so a basename inside an absolute path cannot match.
  const tokens = /\[[^\]]*\]\(\s*(?:<([^>]+)>|((?:[^\s()]|\([^()]*\))+))(?:\s+["'][^"']*["'])?\s*\)|`([^`]+)`|[^\s`\[\]]+/g;
  for (const row of rows) {
    if (!row.visible) continue;
    for (const token of row.raw.matchAll(tokens)) {
      let name = token[1] ?? token[2] ?? token[3];
      if (name === undefined) {
        name = token[0].replace(/^[("'*]+|[.,;:!?)"'*]+$/g, '');
        if (!/\.[\w-]+$/.test(name)) continue;
      }
      if (token[1] || token[2]) {
        try { name = decodeURIComponent(name.split(/[?#]/, 1)[0]); } catch { continue; }
      }
      if (name && !/[:\x00-\x1f]/.test(name) && !path.win32.isAbsolute(name) && !path.isAbsolute(name)) yield name;
    }
  }
}
