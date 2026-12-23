/**
 * Built-in MCP server: `files` (file management).
 *
 * Every path goes through policy.resolvePath(), so the restricted/full access
 * switch is enforced here. Read-only tools are annotated so that approval mode
 * 'ask' lets them run without interrupting the user.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { resolvePath, PolicyError } from './policy.js';
import { trackFile } from '../fileChanges.js';
import {
  collectEntries,
  writeZipFile,
  readZipEntries,
  readZipEntryData,
  safeEntryName
} from './zip.js';

const READ_CAP_BYTES = 2 * 1024 * 1024;
const MAX_READ_CHARS = 12000;
const LIST_CAP = 2000;

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function globToRegExp(glob) {
  const norm = String(glob || '').replace(/\\/g, '/');
  let out = '';
  for (let i = 0; i < norm.length; i++) {
    const c = norm[i];
    if (c === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else if ('\\^$.|+()[]{}'.includes(c)) out += `\\${c}`;
    else out += c;
  }
  return new RegExp(`^${out}$`, 'i');
}

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.cache',
  'venv', '.venv', '__pycache__', '.turbo', '.parcel-cache'
]);

async function* walk(dir, recursive, maxDepth = Infinity, depth = 1) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    yield { entry: e, full, depth };
    if (recursive && depth < maxDepth && e.isDirectory() && !IGNORED_DIRS.has(e.name)) {
      yield* walk(full, true, maxDepth, depth + 1);
    }
  }
}

const PLACEHOLDER_RE = /^\/\*\s*(?:Content|Replacement snippet|Target snippet) elided from history:\s*\d+\s*characters?\s*\*\/$/i;

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function verifyWrite(filePath, expectedContent) {
  const expectedBuf = Buffer.from(expectedContent, 'utf8');
  const expectedSha = sha256Hex(expectedBuf);

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const readBuf = await fsp.readFile(filePath);
      const readSha = sha256Hex(readBuf);
      if (readBuf.length === expectedBuf.length && readSha === expectedSha) {
        return { bytes_written: expectedBuf.length, sha256: readSha, verified: true };
      }
    } catch {}
    await fsp.writeFile(filePath, expectedContent, 'utf8');
  }

  const actualBuf = await fsp.readFile(filePath);
  const actualSha = sha256Hex(actualBuf);
  if (actualBuf.length === expectedBuf.length && actualSha === expectedSha) {
    return { bytes_written: expectedBuf.length, sha256: actualSha, verified: true };
  }
  return {
    ok: false,
    error: 'write_verification_failed',
    expected_len: expectedBuf.length,
    actual_len: actualBuf.length,
    actual_sha: actualSha
  };
}

function isEscaped(content, idx) {
  let count = 0;
  for (let j = idx - 1; j >= 0 && content[j] === '\\'; j--) count++;
  return count % 2 === 1;
}

function lineColAt(content, idx) {
  let line = 1;
  let col = 1;
  for (let i = 0; i < idx && i < content.length; i++) {
    if (content[i] === '\n') { line++; col = 1; }
    else col++;
  }
  return { line, col };
}

function hasClosingQuoteOnLine(content, start, quote, allowBacktickEscape = false) {
  for (let j = start + 1; j < content.length; j++) {
    const ch = content[j];
    if (ch === '\n' || ch === '\r') return false;
    if (ch === quote) {
      if (allowBacktickEscape) {
        let bt = 0;
        for (let k = j - 1; k >= start && content[k] === '`'; k--) bt++;
        if (bt % 2 === 1) continue;
      } else if (isEscaped(content, j)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

function checkDelimiters(content, ext = '') {
  const stack = [];
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const isPy = ext === '.py';
  const isPs = ext === '.ps1';
  const isJsx = ext === '.jsx' || ext === '.tsx';

  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inTripleSingle = false;
  let inTripleDouble = false;
  let inPsHereSingle = false;
  let inPsHereDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let inRegex = false;
  let inRegexClass = false;
  // Track template-literal brace nesting (`${ ... }`) so braces inside
  // expressions are balanced without leaving template-literal mode prematurely.
  const templateBraceDepths = [];
  let lastSigChar = '';
  let lastWord = '';

  const isRegexAllowedAfter = () => {
    if (!lastSigChar) return true;
    if ('(,=:[!&|?;{}+-*%^~<>'.includes(lastSigChar)) return true;
    return /^(return|case|throw|typeof|void|delete|in|of|instanceof|new|yield|await|else|do)$/.test(lastWord);
  };

  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    const next = content[i + 1];

    if (inLineComment) {
      if (c === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (isPs ? (c === '#' && next === '>') : (c === '*' && next === '/')) {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inPsHereSingle) {
      if (c === "'" && next === '@' && (i === 0 || content[i - 1] === '\n')) {
        inPsHereSingle = false;
        i++;
      }
      continue;
    }
    if (inPsHereDouble) {
      if (c === '"' && next === '@' && (i === 0 || content[i - 1] === '\n')) {
        inPsHereDouble = false;
        i++;
      }
      continue;
    }
    if (inTripleSingle) {
      if (c === "'" && content[i + 1] === "'" && content[i + 2] === "'" && !isEscaped(content, i)) {
        inTripleSingle = false;
        i += 2;
      }
      continue;
    }
    if (inTripleDouble) {
      if (c === '"' && content[i + 1] === '"' && content[i + 2] === '"' && !isEscaped(content, i)) {
        inTripleDouble = false;
        i += 2;
      }
      continue;
    }
    if (inRegex) {
      if (c === '\n' || c === '\r') { inRegex = false; inRegexClass = false; continue; }
      if (isEscaped(content, i)) continue;
      if (c === '[') { inRegexClass = true; continue; }
      if (c === ']') { inRegexClass = false; continue; }
      if (c === '/' && !inRegexClass) { inRegex = false; lastSigChar = '/'; lastWord = ''; }
      continue;
    }
    if (inSingle) {
      if (c === '\n' && !isPs && !isEscaped(content, i)) { inSingle = false; continue; }
      if (isPs && c === "'") {
        if (next === "'") { i++; continue; }
        inSingle = false;
        continue;
      }
      if (!isPs && c === "'" && !isEscaped(content, i)) inSingle = false;
      continue;
    }
    if (inDouble) {
      if (c === '\n' && !isPs && !isEscaped(content, i)) { inDouble = false; continue; }
      if (isPs && c === '`') { i++; continue; }
      if (c === '"' && (isPs || !isEscaped(content, i))) inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (c === '$' && next === '{' && !isEscaped(content, i)) {
        templateBraceDepths.push(stack.length);
        stack.push({ ch: '{', pos: i });
        inBacktick = false;
        i++;
        lastSigChar = '{';
        lastWord = '';
        continue;
      }
      if (c === '`' && !isEscaped(content, i)) inBacktick = false;
      continue;
    }

    // Comments
    if (isPy || isPs) {
      if (isPs && c === '<' && next === '#') { inBlockComment = true; i++; continue; }
      if (c === '#') { inLineComment = true; continue; }
    } else {
      if (c === '/' && next === '/') { inLineComment = true; i++; continue; }
      if (c === '/' && next === '*') { inBlockComment = true; i++; continue; }
    }

    // Here-strings (PowerShell)
    if (isPs && c === '@' && (next === "'" || next === '"')) {
      let k = i + 2;
      while (k < content.length && (content[k] === ' ' || content[k] === '\t')) k++;
      if (content[k] === '\r' || content[k] === '\n') {
        if (next === "'") inPsHereSingle = true;
        else inPsHereDouble = true;
        i = k;
        continue;
      }
    }

    // Triple-quoted strings (Python)
    if (isPy && c === "'" && content[i + 1] === "'" && content[i + 2] === "'") {
      inTripleSingle = true; i += 2; continue;
    }
    if (isPy && c === '"' && content[i + 1] === '"' && content[i + 2] === '"') {
      inTripleDouble = true; i += 2; continue;
    }

    // Regex literals (JS/TS/JSX/TSX)
    if (!isPy && !isPs && c === '/' && isRegexAllowedAfter()) {
      let closed = false;
      let inCls = false;
      for (let j = i + 1; j < content.length; j++) {
        const ch = content[j];
        if (ch === '\n' || ch === '\r') break;
        if (isEscaped(content, j)) continue;
        if (ch === '[') inCls = true;
        else if (ch === ']') inCls = false;
        else if (ch === '/' && !inCls) { closed = true; break; }
      }
      if (closed) { inRegex = true; inRegexClass = false; continue; }
    }

    // Strings
    if (c === "'") {
      if (!isJsx || hasClosingQuoteOnLine(content, i, "'")) inSingle = true;
      continue;
    }
    if (c === '"') {
      if (!isJsx || hasClosingQuoteOnLine(content, i, '"')) inDouble = true;
      continue;
    }
    if (!isPy && !isPs && c === '`') { inBacktick = true; continue; }

    if (c === '(' || c === '[' || c === '{') {
      stack.push({ ch: c, pos: i });
      lastSigChar = c;
      lastWord = '';
    } else if (c === ')' || c === ']' || c === '}') {
      if (!stack.length || stack[stack.length - 1].ch !== pairs[c]) {
        const lc = lineColAt(content, i);
        throw new Error(`Unbalanced delimiter "${c}" at line ${lc.line}, col ${lc.col}`);
      }
      stack.pop();
      if (c === '}' && templateBraceDepths.length && stack.length === templateBraceDepths[templateBraceDepths.length - 1]) {
        templateBraceDepths.pop();
        inBacktick = true;
        continue;
      }
      lastSigChar = c;
      lastWord = '';
    } else if (!/\s/.test(c)) {
      lastSigChar = c;
      if (/[A-Za-z0-9_$]/.test(c)) {
        const prev = i > 0 ? content[i - 1] : '';
        lastWord = /[A-Za-z0-9_$]/.test(prev) ? lastWord + c : c;
      } else {
        lastWord = '';
      }
    }
  }
  if (stack.length) {
    const top = stack[stack.length - 1];
    const lc = lineColAt(content, top.pos);
    throw new Error(`Unbalanced opening delimiter "${top.ch}" at line ${lc.line}, col ${lc.col}`);
  }
}

function checkNodeModuleSyntax(content) {
  const r = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: content,
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true
  });
  if (r.error) throw new Error(`Failed to verify module syntax: ${r.error.message}`);
  if (r.status !== 0) {
    const msg = String(r.stderr || r.stdout || `exit ${r.status}`).trim().split(/\r?\n/).slice(0, 6).join('\n');
    throw new Error(`JavaScript module syntax error: ${msg}`);
  }
}

const ESM_HINT_RE = /\b(?:import|export)\s+|Cannot use import statement|Unexpected token 'export'|await is only valid in async|import\.meta/i;

function verifySyntax(filePath, content) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.json') {
    try {
      JSON.parse(content);
    } catch (e) {
      throw new Error(`Invalid JSON: ${e.message}`);
    }
  } else if (ext === '.mjs') {
    checkNodeModuleSyntax(content);
  } else if (ext === '.cjs') {
    try {
      new vm.Script(content, { filename: filePath });
    } catch (e) {
      throw new Error(`JavaScript syntax error: ${e.message}`);
    }
  } else if (ext === '.js') {
    try {
      new vm.Script(content, { filename: filePath });
    } catch (e) {
      // Node projects with "type": "module" use import/export/top-level await in .js files;
      // vm.Script parses strictly as classic script, so fall back to Node's ESM checker.
      if (ESM_HINT_RE.test(e.message) || /(?:^|\n)\s*(?:import|export)\b/.test(content)) {
        checkNodeModuleSyntax(content);
      } else {
        throw new Error(`JavaScript syntax error: ${e.message}`);
      }
    }
  } else if (ext === '.ts' || ext === '.tsx' || ext === '.jsx' || ext === '.ps1' || ext === '.py') {
    checkDelimiters(content, ext);
  }
}

function closestLineHint(text, target) {
  const lines = text.split(/\r?\n/);
  const probe = target.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length >= 4);
  if (!probe) return '';
  const needle = probe.length > 60 ? probe.slice(0, 60) : probe;
  const needleLower = needle.toLowerCase();
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].toLowerCase().includes(needleLower)) {
      hits.push(`${i + 1}: ${lines[i].trim().slice(0, 120)}`);
      if (hits.length >= 3) break;
    }
  }
  return hits.length ? `\nClosest line(s):\n${hits.join('\n')}` : '';
}

function applyOneEdit(text, edit, filePath) {
  const target = typeof edit?.target === 'string' ? edit.target : '';
  if (!target) throw new PolicyError('target snippet cannot be empty');
  const replacement = typeof edit?.replacement === 'string' ? edit.replacement : '';
  if (PLACEHOLDER_RE.test(target.trim()) || PLACEHOLDER_RE.test(replacement.trim())) {
    throw new PolicyError('Refusing to write truncation placeholder: content elided from history');
  }
  const allowMultiple = !!edit?.allow_multiple;

  let workingText = text;
  let workingTarget = target;
  let workingReplacement = replacement;
  let normalizedCrlf = false;

  if (!workingText.includes(workingTarget)) {
    // Handle CRLF vs LF line-ending mismatches cleanly (common on Windows repos).
    const fileHasCrlf = text.includes('\r\n');
    const targetHasCrlf = target.includes('\r\n');
    if (fileHasCrlf || targetHasCrlf) {
      const normText = text.replace(/\r\n/g, '\n');
      const normTarget = target.replace(/\r\n/g, '\n');
      if (normText.includes(normTarget)) {
        workingText = normText;
        workingTarget = normTarget;
        workingReplacement = replacement.replace(/\r\n/g, '\n');
        normalizedCrlf = fileHasCrlf;
      }
    }
  }

  if (!workingText.includes(workingTarget)) {
    const hint = closestLineHint(text, target);
    throw new PolicyError(
      `Target snippet not found in ${filePath}. Make sure the target text matches the file content exactly.${hint}`
    );
  }

  const count = workingText.split(workingTarget).length - 1;
  if (!allowMultiple && count > 1) {
    throw new PolicyError(
      `Target snippet occurs ${count} times in ${filePath}. Provide more surrounding context to match uniquely, or set allow_multiple: true.`
    );
  }

  let updated = allowMultiple
    ? workingText.replaceAll(workingTarget, () => workingReplacement)
    : workingText.replace(workingTarget, () => workingReplacement);
  if (normalizedCrlf) updated = updated.replace(/\n/g, '\r\n');
  return { updated, count };
}

function countLines(s) {
  if (!s) return 0;
  return s.split(/\r?\n/).length;
}

const str = (v) => (typeof v === 'string' ? v : '');

export const fileTools = [
  {
    name: 'list_directory',
    readOnly: true,
    description: 'List the entries of a directory. Returns one line per entry with type, size and name. Relative paths resolve against the allowed root folder.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory to list. Defaults to the root folder.' },
        recursive: { type: 'boolean', description: 'Recurse into subdirectories (skips node_modules and .git). Default false.' },
        max_depth: { type: 'number', description: 'Maximum recursion depth when recursive is true (1 = direct children). Optional.' },
        pattern: { type: 'string', description: 'Optional glob filter matched against the file name, e.g. "*.js".' }
      }
    },
    async handler(args) {
      const dir = resolvePath(str(args.path) || '.', { mustExist: true });
      const st = await fsp.stat(dir);
      if (!st.isDirectory()) throw new PolicyError(`Not a directory: ${dir}`);
      const re = args.pattern ? globToRegExp(String(args.pattern)) : null;
      const maxDepth = Number.isFinite(Number(args.max_depth)) && Number(args.max_depth) > 0
        ? Math.floor(Number(args.max_depth))
        : Infinity;
      const lines = [];
      let skipped = 0;
      for await (const { entry, full } of walk(dir, !!args.recursive, maxDepth)) {
        const rel = path.relative(dir, full);
        if (re && !re.test(entry.name)) continue;
        if (lines.length >= LIST_CAP) {
          skipped++;
          continue;
        }
        let size = '';
        try {
          if (entry.isFile()) size = ` ${fmtBytes((await fsp.stat(full)).size)}`;
        } catch {
          /* ignore unreadable size */
        }
        const kind = entry.isDirectory() ? 'dir ' : entry.isSymbolicLink() ? 'link' : 'file';
        lines.push(`${kind} ${rel}${size}`);
      }
      if (!lines.length) return `No entries in ${dir}`;
      const head = `${dir}\n${lines.length}${skipped ? '+' : ''} entries:\n`;
      return head + lines.join('\n') + (skipped ? `\n...[over ${LIST_CAP} entries, ${skipped} more not shown]` : '');
    }
  },

  {
    name: 'read_file',
    readOnly: true,
    description: 'Read a text file. Returns the content with line numbers. Large reads stop cleanly at a line boundary with an offset hint to continue.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File to read.' },
        offset: { type: 'number', description: '1-based line to start from. Default 1.' },
        limit: { type: 'number', description: 'Maximum number of lines to return. Default 250.' }
      },
      required: ['path']
    },
    async handler(args) {
      const file = resolvePath(str(args.path), { mustExist: true });
      const st = await fsp.stat(file);
      if (st.isDirectory()) throw new PolicyError(`${file} is a directory - use list_directory.`);
      if (st.size > 8 * 1024 * 1024) throw new PolicyError(`File is too large to read (${fmtBytes(st.size)}).`);
      const buf = await fsp.readFile(file);
      if (buf.includes(0)) throw new PolicyError(`"${path.basename(file)}" looks like a binary file (${fmtBytes(st.size)}); it cannot be shown as text.`);
      const all = buf.toString('utf8').split(/\r?\n/);
      const from = Math.max(1, Number(args.offset) || 1);
      if (from > all.length) {
        return `${file} (${all.length} lines, ${fmtBytes(st.size)})\n[offset ${from} is past end of file]`;
      }
      const count = Math.min(Math.max(1, Number(args.limit) || 250), 5000);
      const endLimit = Math.min(all.length, from - 1 + count);
      const outLines = [];
      let usedChars = 0;
      let lastLine = from - 1;
      let charCapped = false;
      for (let lineNo = from; lineNo <= endLimit; lineNo++) {
        const formatted = `${lineNo}: ${all[lineNo - 1]}`;
        const added = formatted.length + (outLines.length ? 1 : 0);
        if (outLines.length && usedChars + added > MAX_READ_CHARS) {
          charCapped = true;
          break;
        }
        outLines.push(formatted);
        usedChars += added;
        lastLine = lineNo;
      }
      const body = outLines.join('\n');
      const more = lastLine < all.length
        ? `\n...[showing lines ${from}-${lastLine} of ${all.length}${charCapped ? ' (char budget)' : ''} — pass offset=${lastLine + 1} to continue]`
        : '';
      return `${file} (${all.length} lines, ${fmtBytes(st.size)})\n${body}${more}`;
    }
  },

  {
    name: 'write_file',
    destructive: true,
    description: 'Create or overwrite a text file (or append to it). Parent folders are created when missing.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File to write.' },
        content: { type: 'string', description: 'Full text content.' },
        append: { type: 'boolean', description: 'Append instead of overwriting. Default false.' }
      },
      required: ['path', 'content']
    },
    async handler(args) {
      const file = resolvePath(str(args.path));
      const content = typeof args.content === 'string' ? args.content : '';
      if (PLACEHOLDER_RE.test(content.trim())) {
        throw new PolicyError('Refusing to write truncation placeholder: content elided from history');
      }

      return trackFile(file, async () => {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        let expected = content;
        if (args.append && fs.existsSync(file)) {
          const prior = await fsp.readFile(file, 'utf8');
          expected = prior + content;
        }
        await fsp.writeFile(file, expected, 'utf8');
        const v = await verifyWrite(file, expected);
        if (v.ok === false) {
          throw new PolicyError(`write_verification_failed: expected ${v.expected_len} B, got ${v.actual_len} B (sha ${v.actual_sha})`);
        }
        const action = args.append ? 'Appended to' : 'Wrote';
        let syntaxWarn = '';
        const ext = path.extname(file).toLowerCase();
        if (ext === '.json' || ext === '.js' || ext === '.mjs' || ext === '.cjs') {
          try { verifySyntax(file, expected); } catch (e) { syntaxWarn = `\n[warning] ${e.message}`; }
        }
        return `${action} ${fmtBytes(Buffer.byteLength(content))} to ${file} (sha256: ${v.sha256.slice(0, 12)}... verified)${syntaxWarn}`;
      });
    }
  },

  {
    name: 'edit_file',
    destructive: true,
    description: 'Replace one exact snippet (target/replacement) or multiple snippets atomically (edits array) in an existing text file. Preserves CRLF/LF line endings and validates syntax before writing.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File to edit.' },
        target: { type: 'string', description: 'Exact text snippet to replace (for a single edit).' },
        replacement: { type: 'string', description: 'New text replacing the target snippet (for a single edit).' },
        allow_multiple: { type: 'boolean', description: 'If true, replaces all occurrences. Default false (must match uniquely).' },
        edits: {
          type: 'array',
          description: 'Optional list of sequential atomic edits applied together before syntax check and write.',
          items: {
            type: 'object',
            properties: {
              target: { type: 'string', description: 'Exact text snippet to replace.' },
              replacement: { type: 'string', description: 'Replacement text.' },
              allow_multiple: { type: 'boolean', description: 'Replace all occurrences. Default false.' }
            },
            required: ['target', 'replacement']
          }
        }
      },
      required: ['path']
    },
    async handler(args) {
      const file = resolvePath(str(args.path), { mustExist: true });
      const st = await fsp.stat(file);
      if (st.isDirectory()) throw new PolicyError(`${file} is a directory - cannot edit.`);
      if (st.size > 8 * 1024 * 1024) throw new PolicyError(`File is too large to edit (${fmtBytes(st.size)}).`);
      const buf = await fsp.readFile(file);
      if (buf.includes(0)) throw new PolicyError(`"${path.basename(file)}" looks like a binary file (${fmtBytes(st.size)}); it cannot be edited as text.`);

      const editList = Array.isArray(args.edits) && args.edits.length
        ? args.edits
        : [{ target: args.target, replacement: args.replacement, allow_multiple: args.allow_multiple }];

      const originalText = buf.toString('utf8');
      let updated = originalText;
      let totalCount = 0;
      for (let idx = 0; idx < editList.length; idx++) {
        try {
          const res = applyOneEdit(updated, editList[idx], file);
          updated = res.updated;
          totalCount += res.count;
        } catch (err) {
          const prefix = editList.length > 1 ? `Edit #${idx + 1} failed: ` : '';
          throw new PolicyError(`${prefix}${err.message}`);
        }
      }

      try {
        verifySyntax(file, updated);
      } catch (err) {
        throw new PolicyError(`Edit produced syntax error in ${path.basename(file)}: ${err.message}`);
      }

      const lineDelta = countLines(updated) - countLines(originalText);
      const deltaStr = lineDelta === 0 ? '±0 lines' : lineDelta > 0 ? `+${lineDelta} lines` : `${lineDelta} lines`;

      return trackFile(file, async () => {
        await fsp.writeFile(file, updated, 'utf8');
        const v = await verifyWrite(file, updated);
        if (v.ok === false) {
          throw new PolicyError(`write_verification_failed: expected ${v.expected_len} B, got ${v.actual_len} B (sha ${v.actual_sha})`);
        }
        return `Successfully replaced ${totalCount} occurrence(s) in ${file} (${deltaStr}, sha256: ${v.sha256.slice(0, 12)}... verified)`;
      });
    }
  },

  {
    name: 'create_directory',
    destructive: true,
    description: 'Create a directory, including any missing parent directories.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Directory to create.' } },
      required: ['path']
    },
    async handler(args) {
      const dir = resolvePath(str(args.path));
      await fsp.mkdir(dir, { recursive: true });
      return `Created directory ${dir}`;
    }
  },

  {
    name: 'delete_path',
    destructive: true,
    description: 'Delete a file, or a directory and everything inside it when recursive is true.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to delete.' },
        recursive: { type: 'boolean', description: 'Delete a directory tree. Default false.' }
      },
      required: ['path']
    },
    async handler(args) {
      const target = resolvePath(str(args.path), { mustExist: true });
      const st = await fsp.stat(target);
      return trackFile(target, async () => {
        if (st.isDirectory()) {
          if (!args.recursive) throw new PolicyError(`${target} is a directory. Pass recursive: true to delete it and its contents.`);
          await fsp.rm(target, { recursive: true, force: true });
          return `Deleted directory tree ${target}`;
        }
        await fsp.rm(target, { force: true });
        return `Deleted ${target}`;
      });
    }
  },

  {
    name: 'move_path',
    destructive: true,
    description: 'Move or rename a file or directory.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Existing path.' },
        to: { type: 'string', description: 'New path.' }
      },
      required: ['from', 'to']
    },
    async handler(args) {
      const src = resolvePath(str(args.from), { mustExist: true });
      const dest = resolvePath(str(args.to));
      return trackFile([src, dest], async () => {
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.rename(src, dest);
        return `Moved ${src} -> ${dest}`;
      });
    }
  },

  {
    name: 'copy_path',
    destructive: true,
    description: 'Copy a file, or a directory tree when recursive is true.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Source path.' },
        to: { type: 'string', description: 'Destination path.' },
        recursive: { type: 'boolean', description: 'Copy a directory tree. Default false.' }
      },
      required: ['from', 'to']
    },
    async handler(args) {
      const src = resolvePath(str(args.from), { mustExist: true });
      const dest = resolvePath(str(args.to));
      return trackFile(dest, async () => {
        await fsp.cp(src, dest, { recursive: !!args.recursive });
        return `Copied ${src} -> ${dest}`;
      });
    }
  },

  {
    name: 'file_info',
    readOnly: true,
    description: 'Show metadata for a path: type, size, modified time and whether it is readable.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path to inspect.' } },
      required: ['path']
    },
    async handler(args) {
      const target = resolvePath(str(args.path), { mustExist: true });
      const st = await fsp.stat(target);
      let readable = true;
      try {
        await fsp.access(target, fs.constants.R_OK);
      } catch {
        readable = false;
      }
      return [
        `path:     ${target}`,
        `type:     ${st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other'}`,
        `size:     ${fmtBytes(st.size)}`,
        `modified: ${st.mtime.toISOString()}`,
        `readable: ${readable}`
      ].join('\n');
    }
  },

  {
    name: 'search_files',
    readOnly: true,
    description: 'Find files by name glob, optionally returning their full text matches. Use this before reading files you do not know exist.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob matched against file names, e.g. "**/*.ts" or "config".' },
        path: { type: 'string', description: 'Directory to search. Defaults to the root folder.' },
        max_results: { type: 'number', description: 'Maximum matches to return. Default 100.' }
      },
      required: ['pattern']
    },
    async handler(args) {
      const root = resolvePath(str(args.path) || '.', { mustExist: true });
      const rawPat = String(args.pattern).replace(/\\/g, '/');
      const hasSlash = rawPat.includes('/');
      const re = globToRegExp(rawPat.includes('*') || rawPat.includes('?') ? rawPat : `*${rawPat}*`);
      const cap = Math.min(Math.max(1, Number(args.max_results) || 100), 1000);
      const hits = [];
      for await (const { entry, full } of walk(root, true)) {
        const relPosix = path.relative(root, full).split(path.sep).join('/');
        if (!re.test(hasSlash ? relPosix : entry.name)) continue;
        hits.push(`${entry.isDirectory() ? 'dir ' : 'file'} ${relPosix}`);
        if (hits.length >= cap) break;
      }
      return hits.length ? `${hits.length} match(es) under ${root}:\n${hits.join('\n')}` : `No files matching "${args.pattern}" under ${root}`;
    }
  },

  {
    name: 'search_text',
    readOnly: true,
    description: 'Search file contents for a regular expression or literal string. Returns file, line number and the matching line.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text or regular expression to find.' },
        path: { type: 'string', description: 'Directory to search. Defaults to the root folder.' },
        glob: { type: 'string', description: 'Only search files matching this glob, e.g. "*.js" or "server/**/*.js". Default "*".' },
        regex: { type: 'boolean', description: 'Treat query as a regular expression. Default false.' },
        ignore_case: { type: 'boolean', description: 'Case-insensitive match. Default true.' },
        max_results: { type: 'number', description: 'Maximum matches to return. Default 100.' }
      },
      required: ['query']
    },
    async handler(args) {
      const root = resolvePath(str(args.path) || '.', { mustExist: true });
      const q = String(args.query ?? '');
      if (!q) throw new PolicyError('query is required');
      const ci = args.ignore_case !== false;
      const qLower = q.toLowerCase();
      let matcher;
      if (args.regex) {
        try {
          matcher = new RegExp(q, ci ? 'i' : '');
        } catch (e) {
          throw new PolicyError(`Invalid regular expression: ${e.message}`);
        }
      } else {
        matcher = null;
      }
      const rawGlob = (str(args.glob) || '*').replace(/\\/g, '/');
      const globHasSlash = rawGlob.includes('/');
      const globRe = globToRegExp(rawGlob);
      const cap = Math.min(Math.max(1, Number(args.max_results) || 100), 500);
      const hits = [];
      let filesScanned = 0;
      let filesSkippedBig = 0;
      for await (const { entry, full } of walk(root, true)) {
        if (!entry.isFile()) continue;
        const relPosix = path.relative(root, full).split(path.sep).join('/');
        if (!globRe.test(globHasSlash ? relPosix : entry.name)) continue;
        let st;
        try {
          st = await fsp.stat(full);
        } catch {
          continue;
        }
        if (st.size > READ_CAP_BYTES) { filesSkippedBig++; continue; }
        let text;
        try {
          text = await fsp.readFile(full, 'utf8');
        } catch {
          continue;
        }
        if (text.includes('\u0000')) continue;
        filesScanned++;
        // Fast whole-file pre-check avoids splitting non-matching files into line arrays.
        const maybeHit = matcher
          ? matcher.test(text)
          : ci
            ? text.toLowerCase().includes(qLower)
            : text.includes(q);
        if (!maybeHit) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const ok = matcher ? matcher.test(line) : ci ? line.toLowerCase().includes(qLower) : line.includes(q);
          if (!ok) continue;
          hits.push(`${relPosix}:${i + 1}: ${line.trim().slice(0, 300)}`);
          if (hits.length >= cap) break;
        }
        if (hits.length >= cap) break;
      }
      const skipNote = filesSkippedBig ? ` (${filesSkippedBig} file(s) > 2 MB skipped)` : '';
      if (!hits.length) return `No matches for "${q}" (scanned ${filesScanned} file(s) under ${root}${skipNote})`;
      return `${hits.length} match(es)${hits.length >= cap ? ' (capped)' : ''}${skipNote}:\n${hits.join('\n')}`;
    }
  },

  {
    name: 'zip',
    destructive: true,
    description: 'Compress files or folders into a .zip archive. Returns the archive path and size. Folders keep their name as the top-level entry; node_modules, .git and build output are skipped.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Destination .zip file. ".zip" is added when the name has no extension.' },
        sources: {
          type: 'array',
          items: { type: 'string' },
          description: 'Files or folders to include. Defaults to the whole working folder.'
        },
        overwrite: { type: 'boolean', description: 'Replace an existing archive. Default false.' }
      },
      required: ['path']
    },
    async handler(args) {
      let dest = resolvePath(str(args.path));
      if (!/\.zip$/i.test(dest)) dest += '.zip';
      if (fs.existsSync(dest) && !args.overwrite) {
        throw new PolicyError(`${dest} already exists. Pass overwrite: true to replace it.`);
      }
      const rawSources = Array.isArray(args.sources) ? args.sources : args.sources ? [args.sources] : ['.'];
      const sources = rawSources.map((s) => resolvePath(str(s), { mustExist: true }));
      const { entries, skipped } = await collectEntries(sources, { exclude: new Set([path.resolve(dest)]) });
      if (!entries.length) throw new PolicyError('Nothing to compress.');
      const result = await writeZipFile(dest, entries);
      const notes = [];
      if (skipped.tooBig) notes.push(`${skipped.tooBig} file(s) skipped (archive size cap)`);
      if (skipped.tooMany) notes.push(`${skipped.tooMany} file(s) skipped (entry cap)`);
      if (skipped.unreadable) notes.push(`${skipped.unreadable} unreadable item(s) skipped`);
      return `Created ${dest} (${result.entries} entries, ${fmtBytes(result.size)})${notes.length ? `\n${notes.join('\n')}` : ''}`;
    }
  },

  {
    name: 'unzip',
    destructive: true,
    description: 'Extract a .zip archive into a folder. Entry paths that would escape the destination are refused. Existing files are skipped unless overwrite is true.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'The .zip file to extract.' },
        to: { type: 'string', description: 'Destination folder. Defaults to a folder named after the archive next to it.' },
        overwrite: { type: 'boolean', description: 'Overwrite existing files. Default false.' }
      },
      required: ['path']
    },
    async handler(args) {
      const zipPath = resolvePath(str(args.path), { mustExist: true });
      const st = await fsp.stat(zipPath);
      if (!st.isFile()) throw new PolicyError(`${zipPath} is not a file.`);
      if (st.size > 512 * 1024 * 1024) throw new PolicyError('Archive is too large to extract (512 MB max).');
      const buf = await fsp.readFile(zipPath);
      const entries = readZipEntries(buf);
      const dest = args.to
        ? resolvePath(str(args.to))
        : path.join(path.dirname(zipPath), path.basename(zipPath).replace(/\.zip$/i, ''));
      // Validate the destination itself against the chat's policy (it may not
      // exist yet, which resolvePath allows).
      resolvePath(dest);

      const dirs = [];
      const files = [];
      const skipped = [];
      for (const entry of entries) {
        const safe = safeEntryName(entry.name);
        if (!safe) {
          skipped.push(`${entry.name} (unsafe path)`);
          continue;
        }
        const abs = path.resolve(dest, safe);
        const rel = path.relative(dest, abs);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
          skipped.push(`${entry.name} (outside target)`);
          continue;
        }
        if (entry.name.endsWith('/')) dirs.push(abs);
        else files.push({ entry, abs });
      }

      let written = 0;
      await trackFile(files.map((f) => f.abs), async () => {
        for (const dir of dirs) await fsp.mkdir(dir, { recursive: true });
        for (const { entry, abs } of files) {
          if (!args.overwrite && fs.existsSync(abs)) {
            skipped.push(`${entry.name} (exists)`);
            continue;
          }
          const data = readZipEntryData(buf, entry);
          await fsp.mkdir(path.dirname(abs), { recursive: true });
          await fsp.writeFile(abs, data);
          written++;
        }
      });
      if (!written && !skipped.length) throw new PolicyError('The archive has no files.');
      const notes = skipped.length ? `\nSkipped ${skipped.length}:\n${skipped.slice(0, 20).join('\n')}${skipped.length > 20 ? '\n…' : ''}` : '';
      return `Extracted ${written} file(s) to ${dest}${notes}`;
    }
  },

  {
    name: 'share_workspace',
    destructive: true,
    description: 'Compress the whole chat working folder into a downloadable .zip archive. Use this when the user asks to share, export or download the workspace. The archive is returned as a produced file the user can download.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional archive path. Default "workspace.zip" in the working folder.' },
        overwrite: { type: 'boolean', description: 'Replace an existing archive. Default true.' }
      }
    },
    async handler(args) {
      const root = resolvePath('.', { mustExist: true });
      let dest = resolvePath(str(args.path) || 'workspace.zip');
      if (!/\.zip$/i.test(dest)) dest += '.zip';
      if (fs.existsSync(dest) && args.overwrite === false) {
        throw new PolicyError(`${dest} already exists. Pass overwrite: true to replace it.`);
      }
      const { entries, skipped } = await collectEntries([root], {
        flat: true,
        exclude: new Set([path.resolve(dest)])
      });
      if (!entries.length) throw new PolicyError('The workspace is empty — nothing to share.');
      const result = await writeZipFile(dest, entries);
      const notes = [];
      if (skipped.tooBig) notes.push(`${skipped.tooBig} file(s) skipped (archive size cap)`);
      if (skipped.tooMany) notes.push(`${skipped.tooMany} file(s) skipped (entry cap)`);
      return `Shared the workspace as ${dest} (${result.entries} entries, ${fmtBytes(result.size)}). The archive is ready to download.${notes.length ? `\n${notes.join('\n')}` : ''}`;
    }
  }
];
