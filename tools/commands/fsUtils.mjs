import fs from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');

export function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === 'bin' ||
      entry.name === 'obj' ||
      entry.name === '.git' ||
      entry.name === '.ref'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (predicate(full, entry.name)) {
      results.push(full);
    }
  }
  return results;
}

export function stripJsCommentsAndStrings(code) {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      out += q;
      i++;
      while (i < code.length) {
        const c = code[i];
        if (c === '\\') {
          out += '  ';
          i += 2;
          continue;
        }
        if (c === q) {
          out += q;
          i++;
          break;
        }
        if (c === '\n') out += '\n';
        else out += ' ';
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function stripJsCommentsOnly(code) {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      let s = q;
      i++;
      while (i < code.length) {
        const c = code[i];
        s += c;
        i++;
        if (c === '\\' && i < code.length) {
          s += code[i];
          i++;
          continue;
        }
        if (c === q) break;
      }
      out += s;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function setJsonVersionText(text, version) {
  const re = /("version"\s*:\s*)"[^"]*"/;
  if (!re.test(text)) throw new Error('"version" field not found');
  return text.replace(re, `$1"${version}"`);
}

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function formatDevTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function formatIsoDate(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function collectFilesRecursive(dir, basePrefix, entries, filterFn = () => true) {
  if (!fs.existsSync(dir)) return;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    const zipName = `${basePrefix}/${item.name}`;
    if (item.isDirectory()) {
      collectFilesRecursive(full, zipName, entries, filterFn);
    } else if (filterFn(full, item.name)) {
      entries.push({ name: zipName, data: fs.readFileSync(full) });
    }
  }
}

export function countLines(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
}
