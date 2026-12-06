/**
 * Live check for the qwen_image built-in MCP server: call generate_image and
 * edit_image handlers directly (no MCP transport needed) and verify PNGs land
 * on disk. Run with: node scratch/verify-image-server.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { imageTools } from '../server/services/builtin/imageServer.js';

const OUT = path.join(os.tmpdir(), 'risrigpt-image-verify');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// The handlers use resolvePath() from the policy context; outside a chat the
// root is the home folder, so write into a subfolder of home instead.
const workdir = path.join(os.homedir(), 'aitemp-image-verify');
fs.rmSync(workdir, { recursive: true, force: true });
fs.mkdirSync(workdir, { recursive: true });

const { runWithPolicy } = await import('../server/services/builtin/policy.js');

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  ok  ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
}

const gen = imageTools.find((t) => t.name === 'generate_image');
const edit = imageTools.find((t) => t.name === 'edit_image');
check('both tools registered', !!gen && !!edit);

console.log('\n[1] generate_image — one-shot generate');
const t0 = Date.now();
const genText = await runWithPolicy({ workdir }, () =>
  gen.handler({ prompt: 'A ceramic teapot on a weathered wooden table, morning sidelight, photorealistic.', size: '1024x1024', path: 'verify-gen.png' })
);
console.log(genText.split('\n').slice(0, 3).join('\n'));
const genAbs = path.join(workdir, 'verify-gen.png');
check('PNG saved', fs.existsSync(genAbs), genAbs);
check('PNG is non-trivial', fs.existsSync(genAbs) && fs.statSync(genAbs).size > 20 * 1024, String(fs.existsSync(genAbs) && fs.statSync(genAbs).size));
check('result mentions stopped server', /stopped after the call/.test(genText));
console.log(`  (${Math.round((Date.now() - t0) / 1000)}s total)`);

console.log('\n[2] edit_image — one-shot edit with the generated image as input');
const t1 = Date.now();
const editText = await runWithPolicy({ workdir }, () =>
  edit.handler({ prompt: 'Change the background to a sunset beach. Keep the teapot, pose, and lighting unchanged.', images: ['verify-gen.png'], path: 'verify-edit.png' })
);
console.log(editText.split('\n').slice(0, 3).join('\n'));
const editAbs = path.join(workdir, 'verify-edit.png');
check('edited PNG saved', fs.existsSync(editAbs), editAbs);
check('edited PNG is non-trivial', fs.existsSync(editAbs) && fs.statSync(editAbs).size > 20 * 1024);
console.log(`  (${Math.round((Date.now() - t1) / 1000)}s total)`);

console.log('\n[3] error paths');
try {
  await runWithPolicy({ workdir }, () => gen.handler({ prompt: '', ratio: '1:1' }));
  check('empty prompt rejected', false);
} catch (e) { check('empty prompt rejected', /prompt/i.test(e.message), e.message); }
try {
  await runWithPolicy({ workdir }, () => gen.handler({ prompt: 'x', ratio: '7:3' }));
  check('unknown ratio rejected', false);
} catch (e) { check('unknown ratio rejected', /ratio/i.test(e.message), e.message); }
try {
  await runWithPolicy({ workdir }, () => edit.handler({ prompt: 'x', images: ['nope.png'] }));
  check('missing input image rejected', false);
} catch (e) { check('missing input image rejected', /nope\.png/i.test(e.message), e.message); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
