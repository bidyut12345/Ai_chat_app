/**
 * Tests for coding agent optimizations and bug fixes:
 * - ESM/TSX/Python/PowerShell syntax & delimiter validation in files__edit_file
 * - Atomic multi-edit, CRLF preservation, closest-line hints, placeholder blocking
 * - Line-boundary read_file truncation with offset hint
 * - Path-glob matching (**\/) and >200KB file search in search_files / search_text
 * - list_directory max_depth and write_file non-blocking syntax warning
 * - policy.describeCall formatting for files__edit_file
 * - Shell abort signal cleanup, head+tail truncation, compact timeout, PS UTF-8
 * - context.js clampToGroup exact-owner lookup, pruneToolCallPayload (target/edits), system budget
 * - chatService extractRawToolCalls multi-param XML, clampText line boundary, buildMessages pruning,
 *   project instruction injection, parallel read-only file calls, loop detection
 * - subagentService file_changes tracking under parent turnMessageId + context clamping/pruning
 *
 * Run with: node test/coding-agent-opt.mjs
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coding-opt-'));
const dbPath = path.join(tmp, 'test.db');
const workDir = path.join(tmp, 'workspace');
fs.mkdirSync(workDir, { recursive: true });
process.env.DB_PATH = dbPath;

let passed = 0;
let failed = 0;
function check(label, ok, extra = '') {
  if (ok) {
    passed++;
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.error(`  \u2717 ${label}${extra ? `\n      ${String(extra).split('\n').join('\n      ')}` : ''}`);
  }
}

async function runUnitAndIntegration() {
  const { db, initDb } = await import('../server/db.js');
  initDb();
  const { runWithPolicy, describeCall } = await import('../server/services/builtin/policy.js');
  const { fileTools } = await import('../server/services/builtin/filesServer.js');
  const { shellTools } = await import('../server/services/builtin/shellServer.js');
  const { chooseCompressCutoff, pruneToolCallPayload, trimMessagesInPlace, estimateTokens } = await import('../server/services/context.js');
  const { buildMessages, clampText, extractRawToolCalls } = await import('../server/services/chatService.js');

  const toolByName = (list, name) => list.find((t) => t.name === name);
  const readTool = toolByName(fileTools, 'read_file');
  const writeTool = toolByName(fileTools, 'write_file');
  const editTool = toolByName(fileTools, 'edit_file');
  const listTool = toolByName(fileTools, 'list_directory');
  const searchFilesTool = toolByName(fileTools, 'search_files');
  const searchTextTool = toolByName(fileTools, 'search_text');
  const runCmdTool = toolByName(shellTools, 'run_command');

  const policy = { workdir: workDir, file_access: 'restricted', shell_access: 'restricted', approval_mode: 'auto' };

  console.log('\n== files__edit_file syntax validation ==');
  await runWithPolicy(policy, async () => {
    // 1. ESM .js and .mjs
    await writeTool.handler({ path: 'esm.js', content: "import fs from 'node:fs';\nexport const val = 1;\n" });
    const esmEdit = await editTool.handler({ path: 'esm.js', target: 'export const val = 1;', replacement: 'export const val = 2;' });
    check('edit_file accepts valid ESM .js with import/export', /Successfully replaced 1 occurrence/.test(esmEdit), esmEdit);

    let esmBad = false;
    try { await editTool.handler({ path: 'esm.js', target: 'export const val = 2;', replacement: 'export const val = {' }); } catch (e) { esmBad = /syntax error/i.test(e.message); }
    check('edit_file still rejects broken ESM .js', esmBad);

    await writeTool.handler({ path: 'mod.mjs', content: "export async function go() { return await Promise.resolve('ok'); }\n" });
    const mjsEdit = await editTool.handler({ path: 'mod.mjs', target: "'ok'", replacement: "'done'" });
    check('edit_file accepts valid .mjs', /Successfully replaced 1 occurrence/.test(mjsEdit), mjsEdit);

    // 2. Python comments & triple quotes
    await writeTool.handler({ path: 'script.py', content: "# don't break on apostrophe (\nDOC = \"\"\"unbalanced { inside docstring\"\"\"\ndef f():\n    return '\\\\'\n" });
    const pyEdit = await editTool.handler({ path: 'script.py', target: "return '\\\\'", replacement: "return 'ok'" });
    check('edit_file accepts valid .py with comments, docstrings, and escaped backslash', /Successfully replaced 1 occurrence/.test(pyEdit), pyEdit);

    let pyBad = false;
    try { await editTool.handler({ path: 'script.py', target: 'def f():', replacement: 'def f(:' }); } catch (e) { pyBad = /line \d+, col \d+/i.test(e.message); }
    check('edit_file rejects broken .py with line/col location', pyBad);

    // 3. PowerShell comments, here-strings, backtick escapes
    await writeTool.handler({ path: 'helper.ps1', content: "# it's fine (\n<# block comment { #>\n$h = @'\n{ raw\n'@\n$x = \"hi `\"there`\"\"\nfunction Test-Ok { return $x }\n" });
    const psEdit = await editTool.handler({ path: 'helper.ps1', target: 'return $x', replacement: 'Write-Output $x' });
    check('edit_file accepts valid .ps1 with comments, here-strings, and backtick quotes', /Successfully replaced 1 occurrence/.test(psEdit), psEdit);

    // 4. TSX/TS regex, JSX apostrophe, escaped backslash, template literal
    await writeTool.handler({ path: 'comp.tsx', content: "const re = /\\}/;\nconst s = '\\\\';\nconst t = `v=${JSON.stringify({ a: 1 })}`;\nexport function App() { return <div>Don't panic</div>; }\n" });
    const tsxEdit = await editTool.handler({ path: 'comp.tsx', target: "Don't panic", replacement: "Stay calm" });
    check('edit_file accepts valid .tsx with regex, escaped backslash, template literal, JSX apostrophe', /Successfully replaced 1 occurrence/.test(tsxEdit), tsxEdit);

    console.log('\n== files__edit_file multi-edit, CRLF, hints & placeholders ==');
    // Multi-edit atomic
    await writeTool.handler({ path: 'multi.txt', content: 'one\ntwo\nthree\nfour\n' });
    const multiOk = await editTool.handler({
      path: 'multi.txt',
      edits: [
        { target: 'one', replacement: 'ONE' },
        { target: 'three', replacement: 'THREE\nTHREE_B' }
      ]
    });
    const multiDisk = fs.readFileSync(path.join(workDir, 'multi.txt'), 'utf8');
    check('edit_file applies multi-edit atomically with line delta', /replaced 2 occurrence/.test(multiOk) && /\+1 lines/.test(multiOk) && multiDisk === 'ONE\ntwo\nTHREE\nTHREE_B\nfour\n', multiOk);

    let multiRollback = false;
    try {
      await editTool.handler({
        path: 'multi.txt',
        edits: [
          { target: 'ONE', replacement: 'CHANGED' },
          { target: 'NONEXISTENT_XYZ', replacement: 'FAIL' }
        ]
      });
    } catch (e) { multiRollback = /Edit #2 failed/.test(e.message); }
    check('edit_file multi-edit writes nothing when edit #2 fails', multiRollback && fs.readFileSync(path.join(workDir, 'multi.txt'), 'utf8') === multiDisk);

    // CRLF preservation
    fs.writeFileSync(path.join(workDir, 'win.txt'), 'alpha\r\nbeta\r\ngamma\r\n', 'utf8');
    await editTool.handler({ path: 'win.txt', target: 'alpha\nbeta', replacement: 'ALPHA\nBETA' });
    const winAfter = fs.readFileSync(path.join(workDir, 'win.txt'), 'utf8');
    check('edit_file matches LF target against CRLF file and preserves CRLF', winAfter === 'ALPHA\r\nBETA\r\ngamma\r\n', JSON.stringify(winAfter));

    // Closest-line hint
    let hintErr = '';
    try { await editTool.handler({ path: 'win.txt', target: 'ALPHA\nWRONG_LINE', replacement: 'X' }); } catch (e) { hintErr = e.message; }
    check('edit_file returns closest-line hint when target is not found', /Closest line\(s\):/.test(hintErr) && /1: ALPHA/.test(hintErr), hintErr);

    // Placeholder blocking
    let phTargetBlocked = false;
    try { await editTool.handler({ path: 'win.txt', target: '/* Target snippet elided from history: 500 characters */', replacement: 'x' }); } catch (e) { phTargetBlocked = /truncation placeholder/i.test(e.message); }
    let phReplBlocked = false;
    try { await editTool.handler({ path: 'win.txt', target: 'ALPHA', replacement: '/* Replacement snippet elided from history: 500 characters */' }); } catch (e) { phReplBlocked = /truncation placeholder/i.test(e.message); }
    check('edit_file blocks target/replacement truncation placeholders', phTargetBlocked && phReplBlocked);

    console.log('\n== files__write_file, read_file, list_directory, search ==');
    const warnWrite = await writeTool.handler({ path: 'bad.json', content: '{ bad json' });
    check('write_file emits non-blocking syntax warning for invalid JSON', /verified/.test(warnWrite) && /\[warning\] Invalid JSON/.test(warnWrite), warnWrite);

    const longLines = Array.from({ length: 200 }, (_, i) => `line_${i + 1}_` + 'a'.repeat(120)).join('\n');
    await writeTool.handler({ path: 'big_lines.txt', content: longLines });
    const rdPart = await readTool.handler({ path: 'big_lines.txt', offset: 1, limit: 200 });
    const mNext = /pass offset=(\d+) to continue/.exec(rdPart);
    check('read_file stops at clean line boundary with offset continuation hint', !!mNext && rdPart.length <= 12500, `len=${rdPart.length}`);
    const lastContentLine = rdPart.split('\n').filter((l) => /^\d+: line_/.test(l)).pop() || '';
    check('read_file next offset equals lastLine + 1', Number(mNext?.[1]) === Number(lastContentLine.split(':')[0]) + 1, `${lastContentLine} -> ${mNext?.[1]}`);

    fs.mkdirSync(path.join(workDir, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'root_file.js'), 'export const ROOT_NEEDLE = 1;\n');
    fs.writeFileSync(path.join(workDir, 'src', 'nested', 'deep.js'), 'export const DEEP_NEEDLE = 2;\n');
    fs.writeFileSync(path.join(workDir, 'src', 'large.js'), '// ' + 'x'.repeat(260000) + '\nexport const BIG_FILE_NEEDLE = 3;\n');

    const depth1 = await listTool.handler({ path: '.', recursive: true, max_depth: 1 });
    check('list_directory respects max_depth=1', depth1.includes('root_file.js') && !depth1.includes('deep.js'), depth1);

    const globAll = await searchFilesTool.handler({ pattern: '**/*.js' });
    check('search_files **/*.js matches both root and nested files', globAll.includes('root_file.js') && globAll.includes('src/nested/deep.js'), globAll);

    const txtGlob = await searchTextTool.handler({ query: 'NEEDLE', glob: 'src/**/*.js' });
    check('search_text supports path glob and files >200KB', txtGlob.includes('src/nested/deep.js') && txtGlob.includes('src/large.js') && !txtGlob.includes('root_file.js'), txtGlob);

    console.log('\n== policy.describeCall ==');
    const dSingle = describeCall('files__edit_file', { path: 'a.js', target: 'old', replacement: 'new' });
    const dMulti = describeCall('files__edit_file', { path: 'a.js', edits: [{ target: '1', replacement: '2' }, { target: '3', replacement: '4' }] });
    check('describeCall formats single and multi edit_file previews', dSingle.title === 'Edit a file' && dSingle.body.includes('- old') && dMulti.title === 'Edit a file (2 changes)', JSON.stringify({ dSingle, dMulti }));

    console.log('\n== shell__run_command ==');
    const truncRes = await runCmdTool.handler({
      command: `${process.execPath} -e "console.log('HEAD_MARK'); for(let i=0;i<200;i++) console.log('MID_'+i+'_0123456789'); console.log('TAIL_MARK')"`,
      max_output_bytes: 1000
    });
    check('shell truncation preserves head+tail and reports truncated', truncRes.includes('HEAD_MARK') && truncRes.includes('TAIL_MARK') && /output truncated/i.test(truncRes), truncRes.slice(0, 400));

    const toRes = await runCmdTool.handler({
      command: process.platform === 'win32' ? 'ping -n 6 127.0.0.1' : 'sleep 5',
      timeout_seconds: 1
    });
    check('shell timeout returns compact object without duplicate summary', toRes?.timed_out === true && !('summary' in toRes) && toRes.timeout_seconds === 1, JSON.stringify(toRes));

    if (process.platform === 'win32') {
      const psUtf8 = await runCmdTool.handler({ command: 'Write-Output "utf8-ok: café — ✓"', interpreter: 'powershell' });
      check('shell PowerShell outputs UTF-8 cleanly', psUtf8.includes('café — ✓'), psUtf8);
    }

    // Abort signal actually kills the running command promptly
    const ac = new AbortController();
    const startAbortMs = Date.now();
    setTimeout(() => ac.abort(), 150);
    let shellAborted = false;
    try {
      await runCmdTool.handler(
        { command: process.platform === 'win32' ? 'ping -n 10 127.0.0.1' : 'sleep 10', timeout_seconds: 30 },
        { signal: ac.signal }
      );
    } catch (e) {
      shellAborted = e?.name === 'AbortError';
    }
    const elapsedAbort = Date.now() - startAbortMs;
    check('shell run_command aborts and terminates promptly on signal', shellAborted && elapsedAbort < 3000, `aborted=${shellAborted} ms=${elapsedAbort}`);
  });

  console.log('\n== context.js & chatService helpers ==');
  // clampToGroup exact owner check (previously pulled back to message #1!)
  const cid = Number(db.prepare("INSERT INTO conversations (title) VALUES ('clamp-exact')").run().lastInsertRowid);
  const ins = db.prepare('INSERT INTO messages (conversation_id, role, content, tool_calls, tool_call_id) VALUES (?, ?, ?, ?, ?)');
  ins.run(cid, 'user', 'first turn', null, null);
  ins.run(cid, 'assistant', '', JSON.stringify([{ id: 'tc_old', type: 'function', function: { name: 'files__read_file', arguments: '{}' } }]), null);
  ins.run(cid, 'tool', 'old result ' + 'x'.repeat(3000), null, 'tc_old');
  ins.run(cid, 'user', 'second turn ' + 'y'.repeat(3000), null, null);
  const secondAsstId = Number(ins.run(cid, 'assistant', '', JSON.stringify([{ id: 'tc_new', type: 'function', function: { name: 'files__read_file', arguments: '{}' } }]), null).lastInsertRowid);
  ins.run(cid, 'tool', 'new result ' + 'z'.repeat(3500), null, 'tc_new');
  ins.run(cid, 'user', 'latest', null, null);
  const cutoff = chooseCompressCutoff(cid, { summarizedUpto: 0, keepTokens: 1000 });
  check('clampToGroup stops before the exact owning tool-call row (not msg #1)', cutoff != null && cutoff > 1 && cutoff === secondAsstId - 1, `cutoff=${cutoff}, secondAsstId=${secondAsstId}`);

  // pruneToolCallPayload prunes target, replacement, and edits[] while keeping path
  const prunedEdit = pruneToolCallPayload({
    id: 'e1',
    type: 'function',
    function: {
      name: 'files__edit_file',
      arguments: JSON.stringify({
        path: 'app.js',
        target: 'T'.repeat(500),
        replacement: 'R'.repeat(600),
        edits: [{ target: 'A'.repeat(300), replacement: 'B'.repeat(300) }]
      })
    }
  });
  const parsedPruned = JSON.parse(prunedEdit.function.arguments);
  check('pruneToolCallPayload elides target, replacement, and edits[] while preserving path',
    parsedPruned.path === 'app.js' &&
    /Target snippet elided/.test(parsedPruned.target) &&
    /Replacement snippet elided/.test(parsedPruned.replacement) &&
    /Target snippet elided/.test(parsedPruned.edits[0].target) &&
    /Replacement snippet elided/.test(parsedPruned.edits[0].replacement),
    prunedEdit.function.arguments
  );

  // trimMessagesInPlace accounts for system tokens
  const trimMsgs = [
    { role: 'system', content: 'S'.repeat(4000) },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'X'.repeat(6000) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 't', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 'Y'.repeat(6000) }
  ];
  const didTrim = trimMessagesInPlace(trimMsgs, 3000);
  check('trimMessagesInPlace trims when system + history exceeds budget', didTrim && trimMsgs[3].content.includes('trimmed') && estimateTokens(trimMsgs) < 4000, `after=${estimateTokens(trimMsgs)}`);

  // buildMessages prunes completed write_file payloads across turns
  const cid2 = Number(db.prepare("INSERT INTO conversations (title) VALUES ('build-prune')").run().lastInsertRowid);
  ins.run(cid2, 'user', 'write big', null, null);
  ins.run(cid2, 'assistant', '', JSON.stringify([{ id: 'w1', type: 'function', function: { name: 'files__write_file', arguments: JSON.stringify({ path: 'huge.txt', content: 'Z'.repeat(5000) }) } }]), null);
  ins.run(cid2, 'tool', 'Wrote 5 KB', null, 'w1');
  const built = buildMessages(cid2, {});
  const builtArgs = built.find((m) => m.role === 'assistant')?.tool_calls?.[0]?.function?.arguments || '';
  check('buildMessages prunes bulky historical write_file arguments', /Content elided from history/.test(builtArgs) && builtArgs.includes('huge.txt'), builtArgs);

  // clampText breaks cleanly on line boundary
  const clamped = clampText('line1\nline2\nline3\n' + 'a'.repeat(100), 20);
  check('clampText breaks on line boundary with omitted count', clamped.startsWith('line1\nline2\nline3\n…[truncated') && !clamped.includes('aa…'), JSON.stringify(clamped));

  // extractRawToolCalls parses ALL parameters and keeps raw string values
  const rawXml = '<tool_call>\n<function=files__write_file>\n<parameter=path>\nnum.txt\n</parameter>\n<parameter=content>\n42\n</parameter>\n<parameter=append>\ntrue\n</parameter>\n</function>\n</tool_call>';
  const parsedXml = extractRawToolCalls(rawXml);
  const xmlArgs = parsedXml ? JSON.parse(parsedXml.toolCalls[0].function.arguments) : null;
  check('extractRawToolCalls parses all XML parameters and preserves string types',
    xmlArgs?.path === 'num.txt' && xmlArgs?.content === '42' && xmlArgs?.append === true,
    JSON.stringify(xmlArgs)
  );
}

async function runEndToEnd() {
  console.log('\n== End-to-end chatService & subagent optimization ==');
  const MOCK_PORT = 4915;
  const APP_PORT = 4914;
  const BASE = `http://127.0.0.1:${APP_PORT}`;
  const e2eWork = path.join(tmp, 'e2e_work');
  fs.mkdirSync(e2eWork, { recursive: true });
  fs.writeFileSync(path.join(e2eWork, 'AGENTS.md'), 'Always use strict assertions.\n');
  fs.writeFileSync(path.join(e2eWork, 'a.txt'), 'alpha\n');
  fs.writeFileSync(path.join(e2eWork, 'b.txt'), 'bravo\n');

  let receivedSystem = '';
  let loopCalls = 0;
  let subagentDoneRound = false;
  let parallelOrder = [];
  let e2eMode = 'parallel';

  const mock = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'mock-gpt' }] }));
    }
    if (req.url === '/v1/chat/completions') {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        const msgs = body.messages || [];
        const sys = msgs.find((m) => m.role === 'system')?.content || '';
        const isSub = sys.includes('autonomous sub-agent');
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        const send = (delta) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
        const end = () => { res.write('data: [DONE]\n\n'); res.end(); };

        if (isSub) {
          if (!msgs.some((m) => m.role === 'tool')) {
            send({ tool_calls: [{ index: 0, id: 'sub_w1', type: 'function', function: { name: 'files__write_file', arguments: JSON.stringify({ path: 'sub_tracked.js', content: 'export const x = 42;\n' }) } }] });
          } else {
            subagentDoneRound = true;
            send({ content: 'Created sub_tracked.js with export const x = 42.' });
          }
          return end();
        }

        if (e2eMode === 'parallel') {
          receivedSystem = sys;
          if (!msgs.some((m) => m.role === 'tool')) {
            send({
              tool_calls: [
                { index: 0, id: 'p1', type: 'function', function: { name: 'files__read_file', arguments: JSON.stringify({ path: 'a.txt' }) } },
                { index: 1, id: 'p2', type: 'function', function: { name: 'files__read_file', arguments: JSON.stringify({ path: 'b.txt' }) } }
              ]
            });
          } else {
            parallelOrder = msgs.filter((m) => m.role === 'tool').map((m) => m.tool_call_id);
            send({ content: 'Read both files cleanly.' });
          }
          return end();
        }

        if (e2eMode === 'loop') {
          loopCalls++;
          send({ tool_calls: [{ index: 0, id: `lp_${loopCalls}`, type: 'function', function: { name: 'files__read_file', arguments: JSON.stringify({ path: 'a.txt' }) } }] });
          return end();
        }

        if (e2eMode === 'subagent') {
          if (!msgs.some((m) => m.role === 'tool')) {
            send({ tool_calls: [{ index: 0, id: 'main_sub', type: 'function', function: { name: 'subagent__run_task', arguments: JSON.stringify({ title: 'Write file', task: 'Create sub_tracked.js', tools: ['files'] }) } }] });
          } else {
            send({ content: 'Sub-agent finished.' });
          }
          return end();
        }

        send({ content: 'ok' });
        end();
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));
  const e2eDb = path.join(tmp, 'e2e.db');
  const app = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      DB_PATH: e2eDb,
      AUTH_DISABLED: '1',
      OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
      OPENAI_MODEL: 'mock-gpt',
      RISRIGPT_LLM_MANAGE: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try { if ((await fetch(`${BASE}/api/health`)).ok) { ready = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!ready) throw new Error('e2e app server failed to start');

    const api = async (p, opts = {}) => {
      const r = await fetch(`${BASE}/api${p}`, {
        headers: { 'Content-Type': 'application/json' },
        ...opts,
        body: opts.body ? JSON.stringify(opts.body) : undefined
      });
      return r.json();
    };
    const runTurn = async (convId, content) => {
      await api('/chat', { method: 'POST', body: { conversation_id: convId, content, use_tools: true } });
      const res = await fetch(`${BASE}/api/chat/stream?conversation_id=${convId}&last_event_id=0`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      const events = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const blocks = buf.split(/\r?\n\r?\n/);
        buf = blocks.pop() ?? '';
        for (const b of blocks) {
          let ev = 'message';
          let data = '';
          for (const line of b.split(/\r?\n/)) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (data) { try { events.push({ event: ev, data: JSON.parse(data) }); } catch {} }
        }
        if (events.some((e) => e.event === 'done')) break;
      }
      return events;
    };

    // 1. Parallel read-only calls + project AGENTS.md + coding guide
    e2eMode = 'parallel';
    const c1 = await api('/conversations', { method: 'POST', body: { title: 'parallel', workdir: e2eWork, approval_mode: 'auto' } });
    const ev1 = await runTurn(c1.id, 'read a and b');
    const results1 = ev1.filter((e) => e.event === 'tool_result').map((e) => e.data);
    check('system prompt injects Working folder and AGENTS.md', receivedSystem.includes(`Working folder: \`${e2eWork}\``) && receivedSystem.includes('Always use strict assertions.'), receivedSystem.slice(0, 400));
    check('parallel read-only calls preserve exact order', parallelOrder.join(',') === 'p1,p2' && results1.length === 2 && results1[0].result.includes('alpha') && results1[1].result.includes('bravo'), JSON.stringify(parallelOrder));

    // 2. Repeated-call loop detection
    e2eMode = 'loop';
    loopCalls = 0;
    const c2 = await api('/conversations', { method: 'POST', body: { title: 'loop', workdir: e2eWork, approval_mode: 'auto' } });
    const ev2 = await runTurn(c2.id, 'repeat');
    const loopRes = ev2.filter((e) => e.event === 'tool_result').map((e) => e.data.result);
    const done2 = ev2.find((e) => e.event === 'done')?.data;
    check('loop detector warns on 3rd identical call and stops at 5th',
      loopCalls === 5 &&
      /Loop warning/.test(loopRes[2] || '') &&
      /repeated the exact same call and result 5 times/i.test(done2?.error || ''),
      `calls=${loopCalls}, doneErr=${done2?.error}`
    );

    // 3. Sub-agent file_changes tracking under parent turnMessageId
    e2eMode = 'subagent';
    const c3 = await api('/conversations', { method: 'POST', body: { title: 'sub-track', workdir: e2eWork, approval_mode: 'auto' } });
    await runTurn(c3.id, 'delegate file creation');
    const changesRes = await api(`/conversations/${c3.id}/fs/changes`);
    const tracked = (changesRes.changes || []).some((ch) => (ch.rel_path || '').includes('sub_tracked.js'));
    check('sub-agent file edits are tracked in file_changes for diff/revert', subagentDoneRound && tracked, JSON.stringify(changesRes));
  } finally {
    try { app.kill('SIGKILL'); } catch {}
    mock.close();
  }
}

runUnitAndIntegration()
  .then(() => runEndToEnd())
  .then(() => {
    console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed\n`);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error(err);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    process.exit(1);
  });
