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

/** Run one numbered section; a throw inside is a FAIL, not a fatal exit. */
async function section(label, fn) {
  console.log(`\n[${label}]`);
  try {
    await fn();
  } catch (e) {
    fail++;
    console.log(`  FAIL section threw: ${e.message}`);
  }
}

const gen = imageTools.find((t) => t.name === 'generate_image');
const edit = imageTools.find((t) => t.name === 'edit_image');
check('both tools registered', !!gen && !!edit);

await section('[1] generate_image — one-shot generate', async () => {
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
});

await section('[2] edit_image — one-shot edit with the generated image as input', async () => {
const t1 = Date.now();
const editText = await runWithPolicy({ workdir }, () =>
  edit.handler({ prompt: 'Change the background to a sunset beach. Keep the teapot, pose, and lighting unchanged.', images: ['verify-gen.png'], path: 'verify-edit.png' })
);
console.log(editText.split('\n').slice(0, 3).join('\n'));
const editAbs = path.join(workdir, 'verify-edit.png');
check('edited PNG saved', fs.existsSync(editAbs), editAbs);
check('edited PNG is non-trivial', fs.existsSync(editAbs) && fs.statSync(editAbs).size > 20 * 1024);
console.log(`  (${Math.round((Date.now() - t1) / 1000)}s total)`);
});

await section('[3] error paths', async () => {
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
});

await section('[4] fast validations (throw before spawning gufo)', async () => {
try {
  await runWithPolicy({ workdir }, () => gen.handler({ prompt: 'x', guidance: 200 }));
  check('guidance out of range rejected', false);
} catch (e) { check('guidance out of range rejected', /guidance/i.test(e.message), e.message); }
try {
  await runWithPolicy({ workdir }, () => gen.handler({ prompt: 'x', strength: 2 }));
  check('strength out of range rejected', false);
} catch (e) { check('strength out of range rejected', /strength/i.test(e.message), e.message); }
try {
  await runWithPolicy({ workdir }, () => gen.handler({ prompt: 'x', loras: ['C:/no/such/lora.safetensors'] }));
  check('missing lora file rejected', false);
} catch (e) { check('missing lora file rejected', /LoRA file not found/i.test(e.message), e.message); }
{
  const props = gen.inputSchema.properties;
  check('generate_image exposes loras/guidance/strength',
    !!props.loras?.items?.properties?.path && props.guidance?.type === 'number' && props.strength?.type === 'number');
  check('edit_image exposes loras/guidance',
    !!edit.inputSchema.properties.loras?.items?.properties?.path && edit.inputSchema.properties.guidance?.type === 'number');
}
});

/** Read width/height from a PNG IHDR header. */
function pngSize(abs) {
  const buf = fs.readFileSync(abs);
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

await section('[5] generate_image — default resolution 512x512', async () => {
const t2 = Date.now();
const defText = await runWithPolicy({ workdir }, () =>
  gen.handler({ prompt: 'A small red kite against a plain sky, simple illustration.', path: 'verify-default.png' })
);
const defAbs = path.join(workdir, 'verify-default.png');
const defSize = fs.existsSync(defAbs) ? pngSize(defAbs) : null;
check('default-size PNG saved', fs.existsSync(defAbs), defAbs);
check('default PNG is 512x512', defSize?.width === 512 && defSize?.height === 512, JSON.stringify(defSize));
check('result mentions stopped server', /stopped after the call/.test(defText));
console.log(`  (${Math.round((Date.now() - t2) / 1000)}s total)`);
});

await section('[6] generate_image — LoRA file path + guidance + strength', async () => {
const loraPath = 'C:\\AI\\gufo-image-models-int8\\loras\\NSFW-LORA-Qwen-Image-2.1\\NSFW Qwen Lora.safetensors';
const t3 = Date.now();
const loraText = await runWithPolicy({ workdir }, () =>
  gen.handler({
    prompt: 'A ceramic teapot on a weathered wooden table, morning sidelight, photorealistic.',
    size: '512x512',
    loras: [{ path: loraPath, scale: 0.9 }],
    guidance: 3.5,
    strength: 1,
    path: 'verify-lora.png'
  })
);
const loraAbs = path.join(workdir, 'verify-lora.png');
check('lora generation saved a PNG', fs.existsSync(loraAbs), loraAbs);
const loraSize = fs.existsSync(loraAbs) ? pngSize(loraAbs) : null;
check('lora PNG is 512x512', loraSize?.width === 512 && loraSize?.height === 512, JSON.stringify(loraSize));
console.log(loraText.split('\n').slice(0, 2).join('\n'));
console.log(`  (${Math.round((Date.now() - t3) / 1000)}s total)`);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
