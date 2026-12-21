/**
 * End-to-end checks for built-in `python` MCP server, per-chat `.venv`
 * isolation, optional `global` mode, shell activation, approval prompts, and
 * offline pip install/list/uninstall.
 *
 * Run with: node test/python.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildZipBuffer } from '../server/services/builtin/zip.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_PORT = 4412;
const MOCK_PORT = 4413;
const BASE = `http://127.0.0.1:${APP_PORT}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-python-test-'));
const dbPath = path.join(tmp, 'test.db');
const aitempDir = path.join(tmp, 'aitemp');
const chatADir = path.join(tmp, 'chat-a');
const chatBDir = path.join(tmp, 'chat-b');
const globalDir = path.join(tmp, 'chat-global');
const shellVenvDir = path.join(tmp, 'chat-shell-venv');
const shellSkipDir = path.join(tmp, 'chat-shell-skip');
const outsideDir = path.join(tmp, 'outside');
for (const d of [aitempDir, chatADir, chatBDir, globalDir, shellVenvDir, shellSkipDir, outsideDir]) {
  fs.mkdirSync(d, { recursive: true });
}
fs.writeFileSync(path.join(outsideDir, 'secret.py'), 'print("should-not-run")\n', 'utf8');

const children = [];
let passed = 0;
let failed = 0;

function check(label, ok, extra = '') {
  if (ok) {
    passed++;
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.log(`  \u2717 ${label}${extra ? `  -> ${extra}` : ''}`);
  }
}

async function waitFor(url, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function api(p, opts = {}) {
  const r = await fetch(`${BASE}/api${p}`, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, ok: r.ok, data };
}

const callTool = (server, tool, args = {}, policy = {}) =>
  api(`/mcp/${server.id}/call`, {
    method: 'POST',
    body: { tool, arguments: args, policy }
  });

function parseSse(raw) {
  const out = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    let event = 'message';
    const data = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trim());
    }
    if (!data.length) continue;
    try { out.push({ event, data: JSON.parse(data.join('\n')) }); } catch { out.push({ event, data: data.join('\n') }); }
  }
  return out;
}

const find = (events, name) => events.find((e) => e.event === name);

async function chatTurn(content, onApproval, policy = {}) {
  const conv = (await api('/conversations', {
    method: 'POST',
    body: { title: 'python turn test', workdir: chatADir, ...policy }
  })).data;
  const ack = await api('/chat', {
    method: 'POST',
    body: { conversation_id: conv.id, content, use_tools: true }
  });
  if (!ack.ok) throw new Error(`POST /chat failed (${ack.status}): ${JSON.stringify(ack.data)}`);

  const res = await fetch(`${BASE}/api/chat/stream?conversation_id=${conv.id}&last_event_id=0`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const events = [];
  let finished = false;
  while (!finished) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const ev of parseSse(chunk)) {
        events.push(ev);
        if (ev.event === 'approval_request' && onApproval) {
          const decision = await onApproval(ev.data);
          await api(`/approvals/${ev.data.id}`, {
            method: 'POST',
            body: { allowed: decision !== 'deny', scope: decision === 'deny' ? 'once' : 'once' }
          });
        }
        if (ev.event === 'done' || ev.event === 'idle') {
          finished = true;
          break;
        }
      }
      if (finished) break;
    }
  }
  try { await reader.cancel(); } catch {}
  return { conv, events };
}

/** Build a tiny valid pure-Python wheel on disk so pip install runs 100% offline. */
async function buildTestWheel(dir) {
  const pkgInit = Buffer.from('MARKER = "risri-offline-wheel-ok"\n', 'utf8');
  const metadata = Buffer.from(
    'Metadata-Version: 2.1\nName: demo-risri\nVersion: 1.0.0\nSummary: Offline test wheel\n',
    'utf8'
  );
  const wheelMeta = Buffer.from(
    'Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: true\nTag: py3-none-any\n',
    'utf8'
  );
  const record = Buffer.from(
    'demo_risri/__init__.py,,\n' +
      'demo_risri-1.0.0.dist-info/METADATA,,\n' +
      'demo_risri-1.0.0.dist-info/WHEEL,,\n' +
      'demo_risri-1.0.0.dist-info/RECORD,,\n',
    'utf8'
  );
  const entries = [
    { name: 'demo_risri/__init__.py', data: pkgInit },
    { name: 'demo_risri-1.0.0.dist-info/METADATA', data: metadata },
    { name: 'demo_risri-1.0.0.dist-info/WHEEL', data: wheelMeta },
    { name: 'demo_risri-1.0.0.dist-info/RECORD', data: record }
  ];
  const { buffer } = await buildZipBuffer(entries);
  const whlPath = path.join(dir, 'demo_risri-1.0.0-py3-none-any.whl');
  fs.writeFileSync(whlPath, buffer);
  return whlPath;
}

const samePath = (a, b) =>
  process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b);

async function main() {
  const mock = spawn(process.execPath, [path.join(ROOT, 'test', 'mock-openai-server.js')], {
    env: { ...process.env, MOCK_PORT: String(MOCK_PORT) },
    stdio: 'ignore'
  });
  children.push(mock);
  const app = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      DB_PATH: dbPath,
      AUTH_DISABLED: '1',
      RISRIGPT_LLM_MANAGE: '0',
      OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
      OPENAI_MODEL: 'mock-gpt'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  children.push(app);

  await waitFor(`${BASE}/api/health`);
  await api('/settings', {
    method: 'PUT',
    body: {
      api_base_url: `http://127.0.0.1:${MOCK_PORT}/v1`,
      model: 'mock-gpt',
      builtin_shell_timeout: '60',
      aitemp_root: aitempDir
    }
  });

  // Give MCP connectAll() a moment
  let mcp = [];
  for (let i = 0; i < 40; i++) {
    mcp = (await api('/mcp')).data;
    const py = mcp.find((s) => s.builtin_key === 'python');
    if (py && py.status === 'connected') break;
    await new Promise((r) => setTimeout(r, 200));
  }

  console.log('\nBuilt-in Python MCP server registration');
  const py = mcp.find((s) => s.builtin_key === 'python');
  const shell = mcp.find((s) => s.builtin_key === 'shell');
  const files = mcp.find((s) => s.builtin_key === 'files');
  check('python server is built in and connected', py?.builtin === true && py?.status === 'connected', JSON.stringify(py));
  check('python exposes 8 tools', py?.tools?.length === 8, String(py?.tools?.length));
  const toolByName = (n) => py?.tools?.find((t) => t.name === n);
  check(
    'env_info and list_packages are read-only; run_python is not',
    toolByName('env_info')?.annotations?.readOnlyHint === true &&
      toolByName('list_packages')?.annotations?.readOnlyHint === true &&
      toolByName('run_python')?.annotations?.readOnlyHint !== true
  );

  console.log('\nPer-chat policy defaults, validation & inheritance');
  const fresh = (await api('/conversations', { method: 'POST', body: { title: 'py defaults' } })).data;
  check(
    'new chat defaults to python_enabled=1 and python_env_mode=venv',
    fresh?.python_enabled === 1 && fresh?.python_env_mode === 'venv',
    JSON.stringify(fresh)
  );
  const badMode = await api(`/conversations/${fresh.id}`, { method: 'PATCH', body: { python_env_mode: 'conda' } });
  check('rejects unknown python_env_mode', badMode.status === 400, JSON.stringify(badMode.data));
  const patchedGlobal = (await api(`/conversations/${fresh.id}`, { method: 'PATCH', body: { python_env_mode: 'global' } })).data;
  check('switches python_env_mode to global', patchedGlobal?.python_env_mode === 'global');
  const sub = (await api('/conversations', { method: 'POST', body: { parent_id: fresh.id, title: 'py sub' } })).data;
  check('sub-chat inherits python_env_mode=global', sub?.python_env_mode === 'global' && sub?.python_enabled === 1);
  const policySnap = (await api('/settings/tool-policy')).data;
  check('tool-policy reports python defaults', policySnap?.python_enabled === true && policySnap?.python_env_mode === 'venv', JSON.stringify(policySnap));
  const badPyExe = await api('/settings', { method: 'PUT', body: { builtin_python_executable: 'python\n--bad' } });
  check('rejects builtin_python_executable with newline', badPyExe.status === 400);

  console.log('\nPer-chat .venv lazy creation & isolation');
  const infoBefore = await callTool(py, 'env_info', {}, { workdir: chatADir, python_env_mode: 'venv', approval_mode: 'auto' });
  check(
    'env_info does not create .venv',
    infoBefore.data?.result?.includes('venv_exists: false') && !fs.existsSync(path.join(chatADir, '.venv')),
    infoBefore.data?.result
  );
  const listBefore = await callTool(py, 'list_packages', {}, { workdir: chatADir, python_env_mode: 'venv', approval_mode: 'auto' });
  check(
    'list_packages does not create .venv',
    listBefore.data?.result?.includes('not created yet') && !fs.existsSync(path.join(chatADir, '.venv')),
    listBefore.data?.result
  );

  const runA = await callTool(py, 'run_python', {
    code: 'import json, os, sys\nprint(json.dumps({"prefix": sys.prefix, "base": sys.base_prefix, "in_venv": sys.prefix != sys.base_prefix, "venv_env": os.environ.get("VIRTUAL_ENV"), "msg": "héllo — नमस्ते", "argv": sys.argv[1:]}))',
    args: ['one', 'two']
  }, { workdir: chatADir, python_env_mode: 'venv', approval_mode: 'auto' });
  const jsonLineA = (runA.data?.result || '').split(/\r?\n/).find((l) => l.startsWith('{"prefix"'));
  const parsedA = jsonLineA ? JSON.parse(jsonLineA) : null;
  const venvADir = path.join(chatADir, '.venv');
  check(
    'run_python auto-creates chat-a/.venv and executes inside it with UTF-8 + args',
    fs.existsSync(venvADir) &&
      parsedA?.in_venv === true &&
      samePath(parsedA?.prefix, venvADir) &&
      samePath(parsedA?.venv_env, venvADir) &&
      parsedA?.msg === 'héllo — नमस्ते' &&
      JSON.stringify(parsedA?.argv) === JSON.stringify(['one', 'two']),
    runA.data?.result
  );

  const whlPath = await buildTestWheel(chatADir);
  const installA = await callTool(py, 'install_packages', {
    packages: [whlPath]
  }, { workdir: chatADir, python_env_mode: 'venv', approval_mode: 'auto' });
  check(
    'install_packages installs offline wheel into chat-a/.venv',
    installA.data?.result?.includes('exit: 0') && installA.data?.result?.includes('demo-risri'),
    installA.data?.result
  );
  const importA = await callTool(py, 'run_python', {
    code: 'import demo_risri; print(demo_risri.MARKER)'
  }, { workdir: chatADir, python_env_mode: 'venv', approval_mode: 'auto' });
  check('installed package imports inside chat-a/.venv', importA.data?.result?.includes('risri-offline-wheel-ok'), importA.data?.result);

  const listA = await callTool(py, 'list_packages', {}, { workdir: chatADir, python_env_mode: 'venv', approval_mode: 'auto' });
  check('list_packages shows demo-risri in chat-a/.venv', /demo[-_]risri/i.test(listA.data?.result || ''), listA.data?.result);

  const importB = await callTool(py, 'run_python', {
    code: 'import demo_risri; print(demo_risri.MARKER)'
  }, { workdir: chatBDir, python_env_mode: 'venv', approval_mode: 'auto' });
  check(
    'chat-b/.venv is isolated from chat-a/.venv',
    fs.existsSync(path.join(chatBDir, '.venv')) && /ModuleNotFoundError/i.test(importB.data?.result || ''),
    importB.data?.result
  );

  const uninstallA = await callTool(py, 'uninstall_packages', {
    packages: ['demo-risri']
  }, { workdir: chatADir, python_env_mode: 'venv', approval_mode: 'auto' });
  check('uninstall_packages removes demo-risri from chat-a/.venv', uninstallA.data?.result?.includes('exit: 0'), uninstallA.data?.result);

  const afterUninst = await callTool(py, 'run_python', {
    code: 'import demo_risri'
  }, { workdir: chatADir, python_env_mode: 'venv', approval_mode: 'auto' });
  check('uninstalled package no longer imports', /ModuleNotFoundError/i.test(afterUninst.data?.result || ''), afterUninst.data?.result);

  console.log('\nScript execution, file policy & venv reset');
  fs.writeFileSync(path.join(chatADir, 'hello.py'), 'import sys\nprint("file-ok", sys.argv[1:])\n', 'utf8');
  const runFile = await callTool(py, 'run_python_file', {
    path: 'hello.py',
    args: ['alpha']
  }, { workdir: chatADir, file_access: 'restricted', shell_access: 'restricted', python_env_mode: 'venv', approval_mode: 'auto' });
  check('run_python_file executes relative script in chat-a/.venv', runFile.data?.result?.includes("file-ok ['alpha']"), runFile.data?.result);

  const blockedFile = await callTool(py, 'run_python_file', {
    path: path.join(outsideDir, 'secret.py')
  }, { workdir: chatADir, file_access: 'restricted', shell_access: 'restricted', python_env_mode: 'venv', approval_mode: 'auto' });
  check('restricted file_access blocks running script outside chat folder', /Access denied/i.test(blockedFile.data?.result || ''), blockedFile.data?.result);

  fs.writeFileSync(path.join(chatADir, '.venv', 'marker.txt'), 'old');
  const resetRes = await callTool(py, 'reset_venv', {}, { workdir: chatADir, python_env_mode: 'venv', approval_mode: 'auto' });
  check(
    'reset_venv wipes and recreates chat-a/.venv',
    resetRes.data?.result?.includes('reset and recreated') &&
      fs.existsSync(path.join(chatADir, '.venv', 'pyvenv.cfg')) &&
      !fs.existsSync(path.join(chatADir, '.venv', 'marker.txt')),
    resetRes.data?.result
  );

  const filesWalk = await callTool(files, 'list_directory', {
    path: '.',
    recursive: true
  }, { workdir: chatADir, file_access: 'restricted', approval_mode: 'auto' });
  check('files__list_directory(recursive) skips .venv contents', !(filesWalk.data?.result || '').includes('pyvenv.cfg'), (filesWalk.data?.result || '').slice(0, 300));

  console.log('\nGlobal Python mode');
  const globalRun = await callTool(py, 'run_python', {
    code: 'import json, os, sys\nprint(json.dumps({"prefix": sys.prefix, "base": sys.base_prefix, "in_venv": sys.prefix != sys.base_prefix, "venv_env": os.environ.get("VIRTUAL_ENV")}))'
  }, { workdir: globalDir, python_env_mode: 'global', approval_mode: 'auto' });
  const jsonLineG = (globalRun.data?.result || '').split(/\r?\n/).find((l) => l.startsWith('{"prefix"'));
  const parsedG = jsonLineG ? JSON.parse(jsonLineG) : null;
  check(
    'global mode runs system Python and never creates .venv',
    !fs.existsSync(path.join(globalDir, '.venv')) &&
      parsedG?.in_venv === false &&
      parsedG?.venv_env === null &&
      samePath(parsedG?.prefix, parsedG?.base),
    globalRun.data?.result
  );
  const globalCreateVenv = await callTool(py, 'create_venv', {}, { workdir: globalDir, python_env_mode: 'global', approval_mode: 'auto' });
  check('create_venv is refused in global mode', /Access denied.*Global Python/i.test(globalCreateVenv.data?.result || ''), globalCreateVenv.data?.result);
  const globalResetVenv = await callTool(py, 'reset_venv', {}, { workdir: globalDir, python_env_mode: 'global', approval_mode: 'auto' });
  check('reset_venv is refused in global mode', /Access denied.*Global Python/i.test(globalResetVenv.data?.result || ''), globalResetVenv.data?.result);

  console.log('\nShell Python environment integration');
  const nonPyShell = await callTool(shell, 'run_command', {
    command: 'echo python rocks'
  }, { workdir: shellSkipDir, python_env_mode: 'venv', approval_mode: 'auto' });
  check(
    'non-Python shell command does not lazily create .venv',
    nonPyShell.data?.result?.includes('python rocks') && !fs.existsSync(path.join(shellSkipDir, '.venv')),
    nonPyShell.data?.result
  );
  const pyShell = await callTool(shell, 'run_command', {
    command: 'python -c "import sys; print(sys.prefix)"'
  }, { workdir: shellVenvDir, python_env_mode: 'venv', approval_mode: 'auto' });
  check(
    'shell python command activates/creates per-chat .venv',
    fs.existsSync(path.join(shellVenvDir, '.venv')) &&
      (pyShell.data?.result || '').toLowerCase().includes(path.join(shellVenvDir, '.venv').toLowerCase()),
    pyShell.data?.result
  );
  const pyShellGlobal = await callTool(shell, 'run_command', {
    command: 'python -c "import sys; print(sys.prefix == sys.base_prefix)"'
  }, { workdir: globalDir, python_env_mode: 'global', approval_mode: 'auto' });
  check(
    'shell python command in global mode uses global Python without creating .venv',
    !fs.existsSync(path.join(globalDir, '.venv')) &&
      (pyShellGlobal.data?.result || '').includes('True') &&
      (pyShellGlobal.data?.result || '').includes('python_env: global'),
    pyShellGlobal.data?.result
  );

  console.log('\nApproval prompts & per-chat toggle');
  const askVenv = await chatTurn('call python__run_python with {"code":"print(42)"}', async () => 'allow', {
    approval_mode: 'ask',
    python_env_mode: 'venv',
    workdir: chatADir
  });
  const reqVenv = find(askVenv.events, 'approval_request');
  check(
    'ask mode prompts with Chat .venv label and executes on allow',
    reqVenv?.data?.title === 'Run Python code (Chat .venv)' &&
      (find(askVenv.events, 'tool_result')?.data?.result || '').includes('42'),
    JSON.stringify({ req: reqVenv?.data, res: find(askVenv.events, 'tool_result')?.data })
  );

  const askGlobal = await chatTurn('call python__run_python with {"code":"print(99)"}', async () => 'allow', {
    approval_mode: 'ask',
    python_env_mode: 'global',
    workdir: globalDir
  });
  const reqGlobal = find(askGlobal.events, 'approval_request');
  check(
    'ask mode prompts with Global Python label when switched to global',
    reqGlobal?.data?.title === 'Run Python code (Global Python)' &&
      (find(askGlobal.events, 'tool_result')?.data?.result || '').includes('99'),
    JSON.stringify({ req: reqGlobal?.data, res: find(askGlobal.events, 'tool_result')?.data })
  );

  const roTurn = await chatTurn('call python__env_info with {}', async () => 'deny', {
    approval_mode: 'ask',
    python_env_mode: 'venv',
    workdir: chatADir
  });
  check('read-only env_info runs without prompting', !find(roTurn.events, 'approval_request') && (find(roTurn.events, 'tool_result')?.data?.result || '').includes('mode: venv'));

  const disabledTurn = await chatTurn('call python__run_python with {"code":"print(1)"}', async () => 'allow', {
    approval_mode: 'auto',
    python_enabled: 0,
    workdir: chatADir
  });
  const lastReq = await (await fetch(`http://127.0.0.1:${MOCK_PORT}/v1/__last-chat-request`)).json();
  const offeredNames = (lastReq?.tools || []).map((t) => t?.function?.name || '');
  check(
    'python_enabled=0 hides python tools from the chat',
    !offeredNames.some((n) => n.startsWith('python__')) &&
      (!find(disabledTurn.events, 'tool_result') || find(disabledTurn.events, 'tool_unavailable') !== undefined),
    JSON.stringify(offeredNames.filter((n) => n.startsWith('python__')))
  );

  await api(`/conversations/${fresh.id}`, { method: 'DELETE' });
  console.log(`\n${failed ? '\u2717' : '\u2713'} ${passed} passed, ${failed} failed\n`);
}

main()
  .catch((e) => {
    failed++;
    console.error('\nFATAL:', e);
  })
  .finally(async () => {
    for (const c of children) c.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 800));
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    process.exit(failed ? 1 : 0);
  });
