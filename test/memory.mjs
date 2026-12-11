/**
 * End-to-end tests for Persistent LLM Memory (separate Manual & Auto stores)
 * INCLUDING Visual Memory (images, faces, objects):
 *   - Built-in `memory` MCP server registered with 7 tools
 *   - Separate `manual_memories` and `auto_memories` SQLite tables + media vault
 *   - Text + visual chat E2E:
 *       * LLM saves manual & auto text memories
 *       * LLM remembers attached face ("latest") + object into vault across chats
 *       * New chat in isolated restricted workspace finds & uses remembered face
 *         via `memory__find_visual_memories` + `memory__use_visual_memory`
 *         (stages into `<workdir>/memory_refs/` AND returns vision `image_url`)
 *       * Vault survives deletion of original chat's workspace
 *   - Promoting auto visual memory preserves image cleanly; clearing removes vault files
 *   - Multi-user account isolation (alice vs bob, including `/image` & `/attach` 404s)
 *   - Headless Chrome UI verification & screenshots (thumbnails, kind filters, `📎 Use in chat`)
 *
 * Run with: node test/memory.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureBrowser, newTab, withPage, evaluate, waitForReady, stopBrowsers } from '../server/services/builtin/cdp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_PORT = 4392;
const AUTH_APP_PORT = 4393;
const MOCK_PORT = 8891;
const CDP_PORT = 9253;
const BASE = `http://127.0.0.1:${APP_PORT}`;
const AUTH_BASE = `http://127.0.0.1:${AUTH_APP_PORT}`;
const SCRATCH = 'C:\\Users\\dasbi\\.gemini\\antigravity\\brain\\92f8cbbc-4ee1-495d-9429-bd77b98929a3\\scratch';

// Real 4x4 PNGs (colored blocks so thumbnails look crisp in screenshots)
const FACE_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGP4z8AARAwMDEwMNAQAFY8BBT6W7vMAAAAASUVORK5CYII=';
const OBJ_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGNgYPjPQARgYmBgYqAhAA/pAQUw9y7rAAAAAElFTkSuQmCC';

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  \u2713 ${label}`);
  } else {
    failed++;
    console.error(`  \u2717 ${label}${detail ? '\n      ' + detail : ''}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ri-mem-'));
const dbPath = path.join(tmp, 'test.db');
const authDbPath = path.join(tmp, 'auth.db');
const workdir1 = path.join(tmp, 'work1');
const workdir2 = path.join(tmp, 'work2');
fs.mkdirSync(workdir1, { recursive: true });
fs.mkdirSync(workdir2, { recursive: true });
const carFile = path.join(workdir1, 'silver-car.png');
fs.writeFileSync(carFile, Buffer.from(OBJ_PNG_B64, 'base64'));
const children = [];

// Smart mock OpenAI server capturing requests and calling memory text & visual tools
let lastRequest = null;
let allRequests = [];
const mock = http.createServer((req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ data: [{ id: 'mock-mem' }] }));
  }
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    lastRequest = body;
    allRequests.push(body);
    const msgs = body.messages || [];
    const lastMsg = msgs[msgs.length - 1];
    const userMsg = [...msgs].reverse().find((m) => m.role === 'user');
    const userText = typeof userMsg?.content === 'string'
      ? userMsg.content
      : (Array.isArray(userMsg?.content) ? userMsg.content.filter((p) => p.type === 'text').map((p) => p.text).join(' ') : '');
    const toolNames = new Set((body.tools || []).map((t) => t.function?.name));

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const sse = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);

    if (lastMsg?.role === 'user' && /remember_text_test/i.test(userText) && toolNames.has('memory__save_memory')) {
      sse({
        id: 'c1',
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_mem_manual',
                type: 'function',
                function: {
                  name: 'memory__save_memory',
                  arguments: JSON.stringify({
                    store: 'manual',
                    category: 'preference',
                    key: 'video_format',
                    content: 'User prefers vertical 9:16 videos at 480x864.'
                  })
                }
              },
              {
                index: 1,
                id: 'call_mem_auto',
                type: 'function',
                function: {
                  name: 'memory__save_memory',
                  arguments: JSON.stringify({
                    store: 'auto',
                    category: 'fact',
                    key: 'gpu_hardware',
                    content: 'User runs local gufo inference on Windows.'
                  })
                }
              }
            ]
          }
        }]
      });
      sse({ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    if (lastMsg?.role === 'user' && /remember_visual_test/i.test(userText) && toolNames.has('memory__remember_visual')) {
      sse({
        id: 'cv1',
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_vis_face',
                type: 'function',
                function: {
                  name: 'memory__remember_visual',
                  arguments: JSON.stringify({
                    store: 'manual',
                    kind: 'face',
                    name: 'Priya',
                    description: 'Young woman with sleek dark updo and warm smile, portrait close-up.',
                    tags: ['priya', 'portrait', 'dark updo', 'heroine'],
                    image_path: 'latest'
                  })
                }
              },
              {
                index: 1,
                id: 'call_vis_obj',
                type: 'function',
                function: {
                  name: 'memory__remember_visual',
                  arguments: JSON.stringify({
                    store: 'auto',
                    kind: 'object',
                    name: 'Silver Electric Car',
                    description: 'Sleek silver electric coupe with slim glowing headlights.',
                    tags: ['car', 'silver', 'electric', 'vehicle'],
                    image_path: 'silver-car.png'
                  })
                }
              }
            ]
          }
        }]
      });
      sse({ id: 'cv1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    if (lastMsg?.role === 'user' && /recall_priya_test/i.test(userText) && toolNames.has('memory__use_visual_memory')) {
      sse({
        id: 'cr1',
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_find_priya',
                type: 'function',
                function: {
                  name: 'memory__find_visual_memories',
                  arguments: JSON.stringify({ query: 'Priya portrait', kind: 'face' })
                }
              },
              {
                index: 1,
                id: 'call_use_priya',
                type: 'function',
                function: {
                  name: 'memory__use_visual_memory',
                  arguments: JSON.stringify({ query: 'Priya', kind: 'face' })
                }
              }
            ]
          }
        }]
      });
      sse({ id: 'cr1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    const reply = lastMsg?.role === 'tool' || (Array.isArray(lastMsg?.content) && lastMsg.content.some((p) => p.type === 'image_url'))
      ? 'Done — memory action completed.'
      : 'Checked your context and ready to help.';
    sse({ id: 'c2', choices: [{ index: 0, delta: { role: 'assistant', content: reply } }] });
    sse({ id: 'c2', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function waitUp(url) {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(url); if (r.ok) return true; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function makeCookieClient(baseUrl) {
  let cookie = '';
  return {
    async req(urlPath, { method = 'GET', body } = {}) {
      const res = await fetch(`${baseUrl}/api${urlPath}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(cookie ? { Cookie: cookie } : {})
        },
        body: body !== undefined ? JSON.stringify(body) : undefined
      });
      const sc = res.headers.get('set-cookie');
      if (sc) cookie = sc.split(';')[0];
      const data = await res.json().catch(() => null);
      return { status: res.status, ok: res.ok, data };
    },
    async raw(urlPath) {
      return fetch(`${baseUrl}/api${urlPath}`, { headers: cookie ? { Cookie: cookie } : {} });
    }
  };
}

async function runChatTurn(convId, content, extra = {}) {
  await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversation_id: convId, content, use_tools: true, ...extra })
  });
  for (let i = 0; i < 60; i++) {
    const r = await (await fetch(`${BASE}/api/chat/running`)).json();
    if (!r.runs.length) break;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function cleanup() {
  try { stopBrowsers(); } catch {}
  for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
  try { mock.close(); } catch {}
  await new Promise((r) => setTimeout(r, 400));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

async function main() {
  await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r));

  const app = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      DB_PATH: dbPath,
      AUTH_DISABLED: '1',
      OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
      OPENAI_MODEL: 'mock-mem',
      RISRIGPT_LLM_MANAGE: '0'
    },
    stdio: 'ignore',
    windowsHide: true
  });
  children.push(app);
  check('scratch app server started', await waitUp(`${BASE}/api/health`));

  console.log('\n== Built-in memory MCP server ==');
  const mcpList = await (await fetch(`${BASE}/api/mcp`)).json();
  const memSrv = mcpList.find((s) => s.name === 'memory');
  check('memory server is built-in and connected with 7 tools', !!memSrv && memSrv.builtin && memSrv.status === 'connected' && memSrv.tools?.length === 7, JSON.stringify(memSrv?.tools?.map((t) => t.name)));

  console.log('\n== Text Memory E2E: manual + auto save & separate stores ==');
  const conv1 = await (await fetch(`${BASE}/api/conversations`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Memory Chat 1', workdir: workdir1 })
  })).json();
  await runChatTurn(conv1.id, 'remember_text_test: I prefer vertical 9:16 videos.');

  const mem1 = await (await fetch(`${BASE}/api/memories`)).json();
  check('manual store saved text memory', mem1.manual.length === 1 && mem1.manual[0].content.includes('vertical 9:16'), JSON.stringify(mem1.manual));
  check('auto store saved automatic text memory separately', mem1.auto.length === 1 && mem1.auto[0].content.includes('local gufo'), JSON.stringify(mem1.auto));

  console.log('\n== Visual Memory E2E: remember face & object, find & use in another chat ==');
  await runChatTurn(conv1.id, 'remember_visual_test: Remember this face as Priya and note the silver car.', {
    image_url: `data:image/png;base64,${FACE_PNG_B64}`
  });

  const memVis = await (await fetch(`${BASE}/api/memories`)).json();
  const priya = memVis.manual.find((m) => m.kind === 'face' && m.key === 'priya');
  const car = memVis.auto.find((m) => m.kind === 'object' && m.key === 'silver_electric_car');
  check('manual face memory saved with image from attached "latest" photo', !!priya && priya.has_image && priya.tags.includes('heroine'), JSON.stringify(priya));
  check('auto object memory saved with image from workspace path', !!car && car.has_image && car.tags.includes('car'), JSON.stringify(car));

  const priyaImgRes = await fetch(`${BASE}${priya.image_url}`);
  check('remembered face image served with 200 + image/png + immutable cache', priyaImgRes.status === 200 && /image\/png/.test(priyaImgRes.headers.get('content-type') || '') && /immutable/.test(priyaImgRes.headers.get('cache-control') || ''));

  // Delete original workspace file to prove vault copy survives independently!
  fs.unlinkSync(carFile);
  const carImgRes = await fetch(`${BASE}${car.image_url}`);
  check('vault image survives deletion of original workspace file', carImgRes.status === 200);

  // Ranked visual search API
  const visSearch = await (await fetch(`${BASE}/api/memories/visuals/search?q=priya+updo&kind=face`)).json();
  check('visual search finds Priya face by name + tag', visSearch.count === 1 && visSearch.items[0].id === priya.id, JSON.stringify(visSearch));

  // Brand-new Chat 2 in a DIFFERENT restricted workspace: recall & use Priya!
  const conv2 = await (await fetch(`${BASE}/api/conversations`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Memory Chat 2 (New Workspace)', workdir: workdir2, file_access: 'restricted' })
  })).json();
  allRequests = [];
  await runChatTurn(conv2.id, 'recall_priya_test: Find Priya and load her face so we can make a video.');

  const sysPrompt2 = allRequests[0]?.messages?.find((m) => m.role === 'system')?.content || '';
  check('new chat system prompt includes Manual Face visual memory hint', sysPrompt2.includes('[FACE IMAGE]') && sysPrompt2.includes('Priya'), sysPrompt2.slice(0, 600));
  check('new chat system prompt includes Auto Object visual memory hint', sysPrompt2.includes('[OBJECT IMAGE]') && sysPrompt2.includes('Silver Electric Car'));

  // Verify the image was staged into conv2's restricted workspace `memory_refs/` AND fed back to vision model!
  const stagedFiles = fs.existsSync(path.join(workdir2, 'memory_refs')) ? fs.readdirSync(path.join(workdir2, 'memory_refs')) : [];
  check('use_visual_memory staged Priya PNG into conv2 restricted workspace memory_refs/', stagedFiles.some((f) => /priya\.png$/i.test(f)), JSON.stringify(stagedFiles));

  const round2Msgs = allRequests[1]?.messages || [];
  const visionBack = round2Msgs.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url' && String(p.image_url?.url || '').startsWith('data:image/png;base64,')));
  check('use_visual_memory feeds recalled face image back into multimodal vision context', visionBack);

  // Disabling memory per-chat hides tools and skips prompt injection
  await fetch(`${BASE}/api/conversations/${conv2.id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mcp_disabled: ['memory'] })
  });
  await runChatTurn(conv2.id, 'Incognito turn');
  const sysPromptOff = lastRequest?.messages?.find((m) => m.role === 'system')?.content || '';
  const hasMemToolOff = (lastRequest?.tools || []).some((t) => t.function?.name?.startsWith('memory__'));
  check('disabling memory per-chat omits memory tools and prompt block', !sysPromptOff.includes('[Persistent Memory') && !hasMemToolOff);

  console.log('\n== Separate store CRUD, dedupe, promote visual, toggle & vault cleanup ==');
  // Dedupe by key updates in place
  const updRes = await (await fetch(`${BASE}/api/memories`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ store: 'manual', key: 'video_format', category: 'preference', content: 'User prefers vertical 9:16 videos at 768x1344.' })
  })).json();
  check('same key updates existing manual memory instead of duplicating', updRes.updated === true && updRes.counts.manual === 2, JSON.stringify(updRes));

  // Auto-remember toggle blocks auto saves while manual still works
  await fetch(`${BASE}/api/memories/settings`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ auto_enabled: false })
  });
  const blockedAuto = await fetch(`${BASE}/api/memories`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ store: 'auto', content: 'Should be skipped when disabled' })
  });
  check('disabling auto-remember skips auto saves (409)', blockedAuto.status === 409);
  await fetch(`${BASE}/api/memories/settings`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ auto_enabled: true })
  });

  // Promote auto object memory -> manual preserves its image!
  const promRes = await (await fetch(`${BASE}/api/memories/auto/${car.id}/promote`, { method: 'POST' })).json();
  const promotedCarImg = promRes.memory?.image_url ? await fetch(`${BASE}${promRes.memory.image_url}`) : null;
  check('promoting auto visual memory into manual preserves its image (200)', promRes.ok === true && promRes.memory?.kind === 'object' && promotedCarImg?.status === 200, JSON.stringify(promRes.memory));

  // Add a fresh auto image memory so both tabs have rich visual cards for Chrome UI test
  await fetch(`${BASE}/api/memories`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      store: 'auto',
      kind: 'image',
      name: 'Neon Street Scene',
      category: 'project',
      tags: ['neon', 'rain', 'city'],
      content: 'Rain-slicked neon city street reference backdrop.',
      image_data_url: `data:image/png;base64,${OBJ_PNG_B64}`
    })
  });

  console.log('\n== Headless Chrome Visual Memory Manager UI ==');
  await ensureBrowser('chrome', { port: CDP_PORT, headless: true });
  const tab = await newTab(CDP_PORT, `${BASE}/#chat=${conv2.id}`);
  await withPage(CDP_PORT, tab.id, async (session) => {
    await waitForReady(session);
    await session.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
    await new Promise((r) => setTimeout(r, 700));

    await evaluate(session, `document.querySelector('#btn-header-memory').click()`);
    await new Promise((r) => setTimeout(r, 450));

    const manualVisUi = await evaluate(session, `({
      open: !!document.querySelector('#dlg-memory')?.open,
      scopeBadge: document.querySelector('.mem-scope-badge')?.textContent,
      thumbs: [...document.querySelectorAll('#mem-list .mem-card-thumb')].map(i => ({ complete: i.complete, w: i.naturalWidth })),
      useBtns: document.querySelectorAll('#mem-list .mem-use-btn').length
    })`);
    check(
      'Manual tab renders visual memory thumbnails, project+global scope badge, and Use in chat buttons',
      manualVisUi.open && /Across all chats|Project .* \+ Global/i.test(manualVisUi.scopeBadge) && manualVisUi.thumbs.length === 2 && manualVisUi.thumbs.every((t) => t.complete && t.w > 0) && manualVisUi.useBtns === 2,
      JSON.stringify(manualVisUi)
    );

    if (fs.existsSync(SCRATCH)) {
      const s1 = await session.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SCRATCH, 'visual_memory_manual_dark.png'), Buffer.from(s1.data, 'base64'));
    }

    // Filter strictly by 👤 Faces
    await evaluate(session, `document.querySelector('#mem-kind-filters [data-kind="face"]').click()`);
    await new Promise((r) => setTimeout(r, 200));
    const faceFiltered = await evaluate(session, `({
      cards: document.querySelectorAll('#mem-list .mem-card').length,
      kind: document.querySelector('#mem-list .mem-card')?.dataset.memKind
    })`);
    check('Faces filter narrows list to face visual memories only', faceFiltered.cards === 1 && faceFiltered.kind === 'face', JSON.stringify(faceFiltered));

    // Switch to Auto tab and screenshot
    await evaluate(session, `document.querySelector('#mem-kind-filters [data-kind="all"]').click(); document.querySelector('#mem-tab-auto').click();`);
    await new Promise((r) => setTimeout(r, 300));
    if (fs.existsSync(SCRATCH)) {
      const s2 = await session.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SCRATCH, 'visual_memory_auto_dark.png'), Buffer.from(s2.data, 'base64'));
    }

    // Click "📎 Use in chat" on Manual tab Priya face -> closes modal & attaches into composer!
    await evaluate(session, `document.querySelector('#mem-tab-manual').click()`);
    await new Promise((r) => setTimeout(r, 200));
    await evaluate(session, `document.querySelector('#mem-list .mem-card[data-mem-kind="face"] .mem-use-btn').click()`);
    await new Promise((r) => setTimeout(r, 450));
    const afterUse = await evaluate(session, `({
      modalClosed: !document.querySelector('#dlg-memory')?.open,
      attCount: state.attachments.length,
      attName: state.attachments[0]?.name || '',
      hasBase64: !!(state.attachments[0]?.data),
      hasThumb: !!document.querySelector('#attachments .att img')
    })`);
    check('Use in chat closes modal and attaches remembered face with base64 + thumbnail', afterUse.modalClosed && afterUse.attCount === 1 && /priya\.png$/i.test(afterUse.attName) && afterUse.hasBase64 && afterUse.hasThumb, JSON.stringify(afterUse));
  });

  // Clearing all removes vault image files cleanly on disk
  const mediaDir = path.join(path.dirname(dbPath), 'memory_media', '1');
  const filesBeforeClear = fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir).length : 0;
  const clearAll = await (await fetch(`${BASE}/api/memories?store=all`, { method: 'DELETE' })).json();
  const filesAfterClear = fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir).length : 0;
  check('clear all wipes both stores AND cleans up vault image files on disk', clearAll.counts.total === 0 && filesBeforeClear > 0 && filesAfterClear === 0, `before=${filesBeforeClear} after=${filesAfterClear}`);

  console.log('\n== Multi-user visual memory isolation (auth enabled) ==');
  const authApp = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(AUTH_APP_PORT),
      DB_PATH: authDbPath,
      AUTH_DISABLED: '0',
      OPENAI_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
      OPENAI_MODEL: 'mock-mem',
      RISRIGPT_LLM_MANAGE: '0'
    },
    stdio: 'ignore',
    windowsHide: true
  });
  children.push(authApp);
  check('auth-enabled scratch server started', await waitUp(`${AUTH_BASE}/api/health`));

  const alice = makeCookieClient(AUTH_BASE);
  const bob = makeCookieClient(AUTH_BASE);
  await alice.req('/auth/register', { method: 'POST', body: { username: 'alice', password: 'secret123' } });
  await alice.req('/settings', { method: 'PUT', body: { allow_registration: '1' } });
  await bob.req('/auth/register', { method: 'POST', body: { username: 'bob', password: 'secret456' } });

  const bobConv = await bob.req('/conversations', { method: 'POST', body: { title: 'Bob chat' } });
  const aliceFace = await alice.req('/memories', {
    method: 'POST',
    body: {
      store: 'manual',
      kind: 'face',
      name: 'Alice Face',
      content: 'Alice private face reference',
      image_data_url: `data:image/png;base64,${FACE_PNG_B64}`
    }
  });
  const aliceImgOk = await alice.raw(`/memories/manual/${aliceFace.data.memory.id}/image`);
  check('alice can fetch her own visual memory image (200)', aliceImgOk.status === 200);
  const bobImgBlocked = await bob.raw(`/memories/manual/${aliceFace.data.memory.id}/image`);
  check('bob cannot fetch alice visual memory image (404)', bobImgBlocked.status === 404);
  const bobAttachBlocked = await bob.req(`/memories/manual/${aliceFace.data.memory.id}/attach`, {
    method: 'POST',
    body: { conversation_id: bobConv.data.id }
  });
  check('bob cannot attach alice visual memory to his chat (404)', bobAttachBlocked.status === 404);

  console.log('\n== Project (main chat) memory shared across sub-chats ==');
  // Re-enable auto-memory on user 1
  await fetch(`${BASE}/api/memories/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ auto_enabled: true })
  });
  // Save a global memory + two project-scoped memories on Project A, then test sub-chat + grandchild + unrelated Project B
  await fetch(`${BASE}/api/memories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ store: 'manual', scope: 'global', content: 'Global rule: keep responses concise' })
  });
  const projA = await (await fetch(`${BASE}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Project Alpha', approval_mode: 'auto' })
  })).json();
  const subA1 = await (await fetch(`${BASE}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parent_id: projA.id, title: 'Sub Alpha 1' })
  })).json();
  const subA2 = await (await fetch(`${BASE}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parent_id: subA1.id, title: 'Sub Alpha Grandchild' })
  })).json();
  const projB = await (await fetch(`${BASE}/api/conversations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Project Beta', approval_mode: 'auto' })
  })).json();

  await fetch(`${BASE}/api/memories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      store: 'manual',
      scope: 'project',
      conversation_id: projA.id,
      category: 'project',
      key: 'alpha_palette',
      content: 'Project Alpha uses midnight indigo and warm gold palette'
    })
  });
  await fetch(`${BASE}/api/memories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      store: 'auto',
      scope: 'project',
      conversation_id: subA1.id,
      category: 'project',
      key: 'alpha_stack',
      content: 'Project Alpha targets 9:16 vertical 480x864 reels'
    })
  });

  const subA2Mems = await (await fetch(`${BASE}/api/memories?conversation_id=${subA2.id}`)).json();
  const projBMems = await (await fetch(`${BASE}/api/memories?conversation_id=${projB.id}`)).json();
  check(
    'grandchild sub-chat sees both main-chat and sibling-sub-chat project memories + global memory',
    subA2Mems.project_id === projA.id &&
      subA2Mems.manual.some((m) => m.key === 'alpha_palette' && m.scope === 'project') &&
      subA2Mems.auto.some((m) => m.key === 'alpha_stack' && m.scope === 'project') &&
      subA2Mems.manual.some((m) => m.content.includes('Global rule') && m.scope === 'global'),
    JSON.stringify({ project_id: subA2Mems.project_id, project_counts: subA2Mems.project_counts })
  );
  check(
    'unrelated Project Beta does NOT see Project Alpha memories (only global)',
    !projBMems.manual.some((m) => m.key === 'alpha_palette') &&
      !projBMems.auto.some((m) => m.key === 'alpha_stack') &&
      projBMems.manual.some((m) => m.content.includes('Global rule')),
    JSON.stringify(projBMems.project_counts)
  );

  // Verify system prompt sent on a sub-chat includes Project Alpha's shared memory block
  allRequests = [];
  await runChatTurn(subA2.id, 'What palette and aspect ratio are we using?');
  const subPromptSys = allRequests.flatMap((r) => r.messages || [])
    .filter((m) => m.role === 'system').map((m) => m.content).join('\n');
  check(
    'sub-chat system prompt includes Project Alpha shared manual + auto memories',
    subPromptSys.includes('Project Alpha uses midnight indigo') &&
      subPromptSys.includes('Project Alpha targets 9:16 vertical') &&
      subPromptSys.includes('Global rule: keep responses concise')
  );

  // Clearing only scope=project removes Project Alpha memories while keeping Global intact
  const clrProj = await (await fetch(`${BASE}/api/memories?store=all&scope=project&conversation_id=${subA1.id}`, { method: 'DELETE' })).json();
  const afterProjClear = await (await fetch(`${BASE}/api/memories?conversation_id=${projA.id}`)).json();
  check(
    'clearing scope=project deletes Project Alpha memories without touching Global memory',
    clrProj.total_cleared === 2 &&
      afterProjClear.project_counts.total === 0 &&
      afterProjClear.manual.some((m) => m.content.includes('Global rule'))
  );
}

main()
  .then(async () => {
    console.log(`\n${failed === 0 ? '\u2713' : '\u2717'} ${passed} passed, ${failed} failed`);
    await cleanup();
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch(async (e) => {
    console.error(e);
    await cleanup();
    process.exit(1);
  });
