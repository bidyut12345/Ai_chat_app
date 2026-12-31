/**
 * Tests for `ming_image` built-in MCP server (Ming-Image-0.2-Design via gufo).
 * Covers registration, config resolution, model probing, CLI args (no --teacache / --lora),
 * strict mandatory parameters, aspect ratio limits (<= 4 MP), prompt validation
 * (natural-language + Figma-style JSON object + 64 KiB cap), mock HTTP end-to-end
 * single/img2img/batch runs, policy summaries, and Settings API persistence.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'risrigpt-ming-test-'));
const dbPath = path.join(tmpRoot, 'test.db');
const workdir = path.join(tmpRoot, 'work');
const modelDir = path.join(tmpRoot, 'ming-model');
const badModelDir = path.join(tmpRoot, 'qwen-model');
const logFile = path.join(tmpRoot, 'mock-ming.jsonl');
const spawnLogFile = path.join(tmpRoot, 'mock-ming-spawns.jsonl');

fs.mkdirSync(workdir, { recursive: true });
fs.mkdirSync(path.join(modelDir, 'transformer'), { recursive: true });
fs.mkdirSync(path.join(modelDir, 'vae'), { recursive: true });
fs.mkdirSync(path.join(modelDir, 'mllm'), { recursive: true });
fs.writeFileSync(
  path.join(modelDir, 'transformer', 'config.json'),
  JSON.stringify({ _class_name: 'DiffusionTransformer', dim: 3840, n_layers: 30 })
);
fs.writeFileSync(path.join(modelDir, 'vae', 'config.json'), JSON.stringify({ _class_name: 'AutoencoderKLQwenImage' }));
fs.writeFileSync(path.join(modelDir, 'mllm', 'tokenizer.json'), '{}');

// Synthetic Qwen-Image directory (must be rejected by isMingImageModelDir)
fs.mkdirSync(badModelDir, { recursive: true });
fs.writeFileSync(path.join(badModelDir, 'model_index.json'), '{}');

// Tiny 1x1 PNG for img2img input & mock server output
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
fs.writeFileSync(path.join(workdir, 'start.png'), TINY_PNG);

const mockJsPath = path.join(tmpRoot, 'mock-gufo-ming.mjs');
fs.writeFileSync(mockJsPath, `
import http from 'node:http';
import fs from 'node:fs';

const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 8081;
const logFile = ${JSON.stringify(logFile)};
const spawnLogFile = ${JSON.stringify(spawnLogFile)};
const pngB64 = ${JSON.stringify(TINY_PNG.toString('base64'))};

fs.appendFileSync(spawnLogFile, JSON.stringify({ args, port }) + '\\n');

const server = http.createServer((req, res) => {
  if (req.url === '/ready') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (req.url === '/v1/images/generations' && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      fs.appendFileSync(logFile, JSON.stringify({ args, payload }) + '\\n');
      const count = Math.max(1, Number(payload.n || 1));
      const data = Array.from({ length: count }, () => ({ b64_json: pngB64 }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ created: Math.floor(Date.now() / 1000), data }));
    });
    return;
  }
  res.writeHead(404);
  res.end('Not found');
});
server.listen(port, '127.0.0.1', () => {
  console.log('[mock-gufo-ming] listening on ' + port);
});
`);

const mockExe = process.platform === 'win32'
  ? path.join(tmpRoot, 'mock-gufo-ming.cmd')
  : path.join(tmpRoot, 'mock-gufo-ming.sh');

if (process.platform === 'win32') {
  fs.writeFileSync(mockExe, `@echo off\r\n"${process.execPath}" "${mockJsPath}" %*\r\n`);
} else {
  fs.writeFileSync(mockExe, `#!/bin/sh\nexec "${process.execPath}" "${mockJsPath}" "$@"\n`);
  fs.chmodSync(mockExe, 0o755);
}

process.env.DB_PATH = dbPath;
process.env.RISRIGPT_LLM_MANAGE = '0';
process.env.RISRIGPT_LLM_START_CMD = '';
process.env.RISRIGPT_MING_IMAGE_EXE = mockExe;
process.env.RISRIGPT_MING_IMAGE_MODEL_DIR = modelDir;
delete process.env.RISRIGPT_MING_IMAGE_SCRIPT;

const { db, initDb, setSetting, getSetting } = await import('../server/db.js');
initDb();
const { BUILTIN_SERVERS, BUILTIN_KEYS, createBuiltinTransport, stopAllBuiltin } = await import('../server/services/builtin/index.js');
const { runWithPolicy, describeCall, PolicyError } = await import('../server/services/builtin/policy.js');
const {
  mingImageTools,
  MING_IMAGE_LORA_DIR,
  DEFAULT_MING_IMAGE_SIZE,
  DEFAULT_MING_IMAGE_STEPS,
  MING_IMAGE_RATIO_SIZES,
  MING_LOAD_LORA_PARAM_SPECS,
  MING_GENERATE_IMAGE_PARAM_SPECS,
  MING_GENERATE_IMAGES_BATCH_PARAM_SPECS,
  MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS,
  buildDefaultImageParams,
  isMingImageModelDir,
  resolveMingImageConfig,
  discoverMingImageLoras,
  inspectMingLoraHeader,
  resolveMingLoraSpecs,
  buildMingImageServerArgs,
  normalizeMingPrompt,
  commonMingArgs
} = await import('../server/services/builtin/mingImageServer.js');

/** Write a minimal valid `.safetensors` file with the given JSON header. */
function writeMockSafetensors(filePath, header) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const hdrBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(hdrBuf.length), 0);
  fs.writeFileSync(filePath, Buffer.concat([lenBuf, hdrBuf]));
}

const fakeLoraDir = path.join(tmpRoot, 'ming-loras');
writeMockSafetensors(path.join(fakeLoraDir, 'style_alpha.safetensors'), {
  __metadata__: { ss_base_model_version: 'zimage' },
  'diffusion_model.layers.0.attention.to_q.lora_A.weight': { dtype: 'BF16', shape: [32, 3840], data_offsets: [0, 0] },
  'diffusion_model.layers.0.attention.to_q.lora_B.weight': { dtype: 'BF16', shape: [3840, 32], data_offsets: [0, 0] }
});
writeMockSafetensors(path.join(fakeLoraDir, 'nested', 'lokr_beta.safetensors'), {
  __metadata__: { ss_base_model_version: 'zimage' },
  'diffusion_model.layers.0.attention.to_k.lokr_w1': { dtype: 'BF16', shape: [4, 4], data_offsets: [0, 0] },
  'diffusion_model.layers.0.attention.to_k.lokr_w2': { dtype: 'BF16', shape: [960, 960], data_offsets: [0, 0] }
});
// Synthetic transformer shard header matching layers.0.attention.to_q/k
writeMockSafetensors(path.join(modelDir, 'transformer', 'shard-00001.safetensors'), {
  'layers.0.attention.to_q.weight': { dtype: 'BF16', shape: [3840, 3840], data_offsets: [0, 0] },
  'layers.0.attention.to_k.weight': { dtype: 'BF16', shape: [3840, 3840], data_offsets: [0, 0] }
});
fs.writeFileSync(
  path.join(modelDir, 'transformer', 'diffusion_pytorch_model.safetensors.index.json'),
  JSON.stringify({
    weight_map: {
      'layers.0.attention.to_q.weight': 'shard-00001.safetensors',
      'layers.0.attention.to_k.weight': 'shard-00001.safetensors'
    }
  })
);

const policy = {
  approval: 'auto',
  fileAccess: 'restricted',
  shellAccess: 'restricted',
  workdir
};

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}:`, err?.stack || err);
  }
}

const byName = Object.fromEntries(mingImageTools.map((t) => [t.name, t]));

console.log('\n== Ming-Image-0.2-Design tests ==');

await test('ming_image is registered in BUILTIN_KEYS and creates transport', async () => {
  assert.ok(BUILTIN_KEYS.includes('ming_image'));
  assert.equal(BUILTIN_SERVERS.ming_image.tools.length, 4);
  assert.ok(createBuiltinTransport('ming_image'));
  const names = mingImageTools.map((t) => t.name).sort();
  assert.deepEqual(names, ['generate_image', 'generate_images_batch', 'list_loras', 'load_lora']);
  assert.equal(byName.list_loras.readOnly, true);
  assert.equal(byName.load_lora.readOnly, true);
  if (process.platform === 'win32') {
    assert.equal(MING_IMAGE_LORA_DIR, 'C:\\AI\\gufo-image-models-ming-02\\lora');
  }
});

await test('schemas require every property 1-to-1 and include loras while omitting teacache', async () => {
  const load = byName.load_lora;
  assert.deepEqual(Object.keys(load.inputSchema.properties).sort(), [...load.inputSchema.required].sort());

  const gen = byName.generate_image;
  const genProps = Object.keys(gen.inputSchema.properties).sort();
  const genReq = [...gen.inputSchema.required].sort();
  assert.deepEqual(genProps, genReq);
  assert.ok('loras' in gen.inputSchema.properties);
  assert.ok(!('enable_teacache' in gen.inputSchema.properties));
  assert.equal(DEFAULT_MING_IMAGE_SIZE, '2048x2048');
  assert.equal(DEFAULT_MING_IMAGE_STEPS, 12);

  const batch = byName.generate_images_batch;
  const batchProps = Object.keys(batch.inputSchema.properties).sort();
  const batchReq = [...batch.inputSchema.required].sort();
  assert.deepEqual(batchProps, batchReq);
  const itemProps = Object.keys(batch.inputSchema.properties.items.items.properties).sort();
  const itemReq = [...batch.inputSchema.properties.items.items.required].sort();
  assert.deepEqual(itemProps, itemReq);
  assert.ok('loras' in batch.inputSchema.properties.items.items.properties);
  assert.ok(!('enable_teacache' in batch.inputSchema.properties.items.items.properties));
});

await test('all MING_IMAGE_RATIO_SIZES are multiples of 32, <=4096, and <=4MP', async () => {
  for (const [ratio, sz] of Object.entries(MING_IMAGE_RATIO_SIZES)) {
    const m = /^(\d+)x(\d+)$/.exec(sz);
    assert.ok(m, `bad size format for ${ratio}: ${sz}`);
    const w = Number(m[1]);
    const h = Number(m[2]);
    assert.equal(w % 32, 0, `${ratio} width ${w} not multiple of 32`);
    assert.equal(h % 32, 0, `${ratio} height ${h} not multiple of 32`);
    assert.ok(w >= 32 && w <= 4096 && h >= 32 && h <= 4096, `${ratio} out of bounds: ${sz}`);
    assert.ok(w * h <= 4 * 1024 * 1024, `${ratio} exceeds 4MP: ${sz} (${w * h})`);
  }
});

await test('isMingImageModelDir validates Ming model layout and rejects Qwen/empty dirs', async () => {
  assert.equal(isMingImageModelDir(modelDir), true);
  assert.equal(isMingImageModelDir(badModelDir), false);
  assert.equal(isMingImageModelDir(path.join(tmpRoot, 'missing')), false);

  const realDir = 'C:\\AI\\gufo-image-models-ming-02';
  if (process.platform === 'win32' && fs.existsSync(realDir)) {
    assert.equal(isMingImageModelDir(realDir), true, `expected real ${realDir} to validate`);
  }
});

await test('resolveMingImageConfig honors env, directory setting, and .cmd launcher setting', async () => {
  assert.equal(resolveMingImageConfig().modelDir, modelDir);

  const launcher = path.join(tmpRoot, 'custom-ming.cmd');
  fs.writeFileSync(launcher, `@echo off\r\npowershell -File "run.ps1" -ModelLocation "${modelDir}"\r\n`);
  setSetting('ming_image_model_script', launcher);
  assert.equal(resolveMingImageConfig().modelDir, modelDir);

  setSetting('ming_image_model_script', badModelDir);
  assert.equal(resolveMingImageConfig().modelDir, badModelDir);

  setSetting('ming_image_model_script', '');
  assert.equal(resolveMingImageConfig().modelDir, modelDir);
  assert.equal(getSetting('ming_image_model_script'), '');
});

await test('buildMingImageServerArgs omits --teacache, emits --lora when requested, and sets --max-request-bytes', async () => {
  const args = buildMingImageServerArgs({ modelDir, port: 12345 });
  assert.equal(args[0], 'serve');
  assert.equal(args[1], 'image');
  assert.ok(args.includes('--model'));
  assert.ok(args.includes(modelDir));
  assert.ok(args.includes('--served-model-name'));
  assert.ok(args.includes('Ming-Image-0.2-Design'));
  assert.ok(args.includes('--max-request-bytes'));
  assert.ok(args.includes('33554432'));
  assert.ok(args.includes('--no-webui'));
  assert.ok(!args.some((a) => a.includes('teacache')), `must not pass --teacache: ${args.join(' ')}`);
  assert.ok(!args.some((a) => a.includes('lora')), `must not pass --lora when empty: ${args.join(' ')}`);

  const withLora = buildMingImageServerArgs({
    modelDir,
    port: 12345,
    loraArgs: ['style_alpha=C:\\loras\\style_alpha.safetensors', 'lokr_beta=C:\\loras\\lokr_beta.safetensors']
  });
  assert.ok(!withLora.some((a) => a.includes('teacache')));
  assert.ok(withLora.includes('--lora'));
  assert.ok(withLora.includes('style_alpha=C:\\loras\\style_alpha.safetensors'));
  assert.ok(withLora.includes('lokr_beta=C:\\loras\\lokr_beta.safetensors'));
});

await test('list_loras and load_lora discover, inspect, and validate synthetic + real LoRAs', async () => {
  const prevEnv = process.env.RISRIGPT_MING_IMAGE_LORA_DIR;
  try {
    process.env.RISRIGPT_MING_IMAGE_LORA_DIR = fakeLoraDir;
    const listed = discoverMingImageLoras();
    assert.equal(listed.length, 2);
    assert.deepEqual(listed.map((l) => l.name), ['lokr_beta', 'style_alpha']);

    const listText = await runWithPolicy(policy, () => byName.list_loras.handler({}));
    assert.match(listText, /Available Ming-Image-0\.2-Design LoRAs \(2\)/);
    assert.match(listText, /style_alpha.*lora_A\/B.*rank 32.*base zimage/);
    assert.match(listText, /lokr_beta.*lokr.*w1=4x4.*base zimage/);
    assert.match(listText, /gufo ming-image-02 supports LoRA/);
    assert.ok(!listText.includes('does not support applying LoRA adapters yet'));

    const loadedRaw = await runWithPolicy(policy, () => byName.load_lora.handler({ lora: 'style_alpha', scale: 0.8 }));
    const loaded = JSON.parse(loadedRaw);
    assert.equal(loaded.ready_for_request, true);
    assert.equal(loaded.gufo_runtime_supported, true);
    assert.deepEqual(loaded.warnings, []);
    assert.deepEqual(loaded.lora, { name: 'style_alpha', scale: 0.8 });
    assert.equal(loaded.format, 'lora_A/B');
    assert.deepEqual(loaded.ranks, ['32']);
    assert.deepEqual(loaded.transformer_compatibility, { matched: 1, mismatched: 0, missing: 0 });
    assert.match(loaded.cli_arg, /^--lora style_alpha=/);

    const loadedLokr = JSON.parse(await runWithPolicy(policy, () => byName.load_lora.handler({
      lora: path.join(fakeLoraDir, 'nested', 'lokr_beta.safetensors'),
      scale: 1
    })));
    assert.equal(loadedLokr.format, 'lokr');
    assert.deepEqual(loadedLokr.transformer_compatibility, { matched: 1, mismatched: 0, missing: 0 });

    await assert.rejects(
      () => runWithPolicy(policy, () => byName.load_lora.handler({ lora: 'style_alpha' })),
      (err) => err instanceof PolicyError && err.message.includes('scale')
    );
    await assert.rejects(
      () => runWithPolicy(policy, () => byName.load_lora.handler({ lora: 'missing_adapter', scale: 1 })),
      (err) => err instanceof PolicyError && err.message.includes('not found')
    );
    await assert.rejects(
      () => runWithPolicy(policy, () => byName.load_lora.handler({ lora: 'style_alpha', scale: 12 })),
      (err) => err instanceof PolicyError && err.message.includes('-10..10')
    );

    const badFile = path.join(fakeLoraDir, 'corrupt.safetensors');
    fs.writeFileSync(badFile, 'not-a-safetensors');
    await assert.rejects(
      () => runWithPolicy(policy, () => byName.load_lora.handler({ lora: badFile, scale: 1 })),
      (err) => err instanceof PolicyError && err.message.includes('Invalid LoRA safetensors')
    );
    fs.unlinkSync(badFile);

    const unsupportedFile = path.join(fakeLoraDir, 'unsupported_hada.safetensors');
    writeMockSafetensors(unsupportedFile, {
      'lora_te_0.hada_w1_a': { dtype: 'F8_E4M3', shape: [4, 4], data_offsets: [0, 0] }
    });
    const unsupportedRes = JSON.parse(await runWithPolicy(policy, () => byName.load_lora.handler({ lora: unsupportedFile, scale: 1 })));
    assert.equal(unsupportedRes.gufo_runtime_supported, false);
    assert.equal(unsupportedRes.ready_for_request, false);
    assert.ok(unsupportedRes.warnings.some((w) => w.includes('F8_E4M3')));
    assert.ok(unsupportedRes.warnings.some((w) => w.includes('text-encoder')));
    assert.ok(unsupportedRes.warnings.some((w) => w.includes('LyCORIS')));
    fs.unlinkSync(unsupportedFile);

    const emptyDir = path.join(tmpRoot, 'empty-ming-loras');
    fs.mkdirSync(emptyDir, { recursive: true });
    process.env.RISRIGPT_MING_IMAGE_LORA_DIR = emptyDir;
    const emptyText = await runWithPolicy(policy, () => byName.list_loras.handler({}));
    assert.match(emptyText, /No \.safetensors LoRAs found/);

    // Verify real C:\AI\gufo-image-models-ming-02\lora folder when present on host
    const realLoraDir = 'C:\\AI\\gufo-image-models-ming-02\\lora';
    const realModelDir = 'C:\\AI\\gufo-image-models-ming-02';
    if (process.platform === 'win32' && fs.existsSync(realLoraDir)) {
      delete process.env.RISRIGPT_MING_IMAGE_LORA_DIR;
      const realLoras = discoverMingImageLoras(realLoraDir, { inspect: true });
      assert.equal(realLoras.length, 12, `expected 12 LoRAs in ${realLoraDir}, got ${realLoras.length}`);
      for (const l of realLoras) {
        assert.deepEqual(l.warnings, [], `unexpected warning on ${l.name}: ${l.warnings?.join('; ')}`);
      }
      const lingerie = inspectMingLoraHeader(path.join(realLoraDir, 'lora-lingerie.safetensors'), { modelDir: realModelDir });
      assert.equal(lingerie.format, 'lora_A/B');
      assert.deepEqual(lingerie.compatibility, { matched: 240, mismatched: 0, missing: 0 });
      const anal = inspectMingLoraHeader(path.join(realLoraDir, 'lora-anal.safetensors'), { modelDir: realModelDir });
      assert.equal(anal.format, 'lokr');
      assert.deepEqual(anal.compatibility, { matched: 240, mismatched: 0, missing: 0 });
      const pornMaster = inspectMingLoraHeader(path.join(realLoraDir, 'lora-porn-master.safetensors'), { modelDir: realModelDir });
      assert.equal(pornMaster.format, 'diff+diff_b+lora_down/up+qkv');
      assert.deepEqual(pornMaster.compatibility, { matched: 451, mismatched: 0, missing: 0 });
      assert.deepEqual(pornMaster.warnings, []);
    }
  } finally {
    if (prevEnv === undefined) delete process.env.RISRIGPT_MING_IMAGE_LORA_DIR;
    else process.env.RISRIGPT_MING_IMAGE_LORA_DIR = prevEnv;
  }
});

await test('normalizeMingPrompt & commonMingArgs validate string, JSON object, 64KiB cap, ratios, and errors', async () => {
  assert.equal(normalizeMingPrompt('  Poster design  '), 'Poster design');
  const objPrompt = { canvas: { width: 1024, height: 1024 }, layers: [{ type: 'text', text: 'FLOW' }] };
  assert.equal(normalizeMingPrompt(objPrompt), JSON.stringify(objPrompt));
  assert.throws(() => normalizeMingPrompt('   '), PolicyError);
  assert.throws(() => normalizeMingPrompt({}), PolicyError);
  assert.throws(() => normalizeMingPrompt('a'.repeat(65537)), PolicyError);

  const byRatio = commonMingArgs({ prompt: 'UI mockup', ratio: '16:9', size: null, steps: 12, background: 'transparent' });
  assert.equal(byRatio.size, '2560x1440');
  assert.equal(byRatio.steps, 12);
  assert.equal(byRatio.background, 'transparent');

  const auto = commonMingArgs({ prompt: 'Icon', size: 'auto' });
  assert.equal(auto.size, 'auto');

  const defSize = commonMingArgs({ prompt: 'Hero', size: null, ratio: null });
  assert.equal(defSize.size, '2048x2048');

  assert.throws(() => commonMingArgs({ prompt: 'x', size: '2432x1824' }), PolicyError); // > 4MP!
  assert.throws(() => commonMingArgs({ prompt: 'x', size: '1000x1000' }), PolicyError); // not multiple of 32
  assert.throws(() => commonMingArgs({ prompt: 'x', ratio: '21:9', size: null }), PolicyError);
  assert.throws(() => commonMingArgs({ prompt: 'x', steps: 1 }), PolicyError);
  assert.throws(() => commonMingArgs({ prompt: 'x', guidance_scale: 150 }), PolicyError);
  assert.throws(() => commonMingArgs({ prompt: 'x', strength: 0 }), PolicyError);
  assert.throws(() => commonMingArgs({ prompt: 'x', n: 11 }), PolicyError);
  assert.throws(() => commonMingArgs({ prompt: 'x', background: 'checker' }), PolicyError);
  assert.throws(() => commonMingArgs({ prompt: 'x', negative_prompt: 'z'.repeat(65537) }), PolicyError);
});

await test('strict mandatory parameter validation lists missing params and defaults', async () => {
  await assert.rejects(
    () => runWithPolicy(policy, () => byName.generate_image.handler({ prompt: 'Missing defaults' })),
    (err) => err instanceof PolicyError &&
      err.message.includes('background') &&
      err.message.includes('steps') &&
      err.message.includes('2048x2048') &&
      err.message.includes('12')
  );
  await assert.rejects(
    () => runWithPolicy(policy, () => byName.generate_images_batch.handler({ items: [{ prompt: 'x' }] })),
    (err) => err instanceof PolicyError && err.message.includes('use_prev_output') && err.message.includes('background')
  );
});

await test('generate_image end-to-end works for JSON prompt, transparent bg, img2img, and loras', async () => {
  if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
  if (fs.existsSync(spawnLogFile)) fs.unlinkSync(spawnLogFile);
  const prevEnv = process.env.RISRIGPT_MING_IMAGE_LORA_DIR;
  process.env.RISRIGPT_MING_IMAGE_LORA_DIR = fakeLoraDir;
  try {
    const jsonPrompt = { title: 'Flow Landing', cta: 'Start free' };
    const args = buildDefaultImageParams(MING_GENERATE_IMAGE_PARAM_SPECS, {
      prompt: jsonPrompt,
      background: 'transparent',
      size: '1024x1024',
      steps: 12,
      strength: 0.7,
      image: 'start.png',
      loras: [{ name: 'style_alpha', scale: 0.75 }],
      path: 'ai_images/ming-test.png'
    });
    const res = await runWithPolicy(policy, () => byName.generate_image.handler(args));
    assert.match(res, /Generated 1 image\(s\) with Ming-Image-0\.2-Design/);
    assert.match(res, /ai_images\/ming-test\.png/);
    assert.ok(fs.existsSync(path.join(workdir, 'ai_images', 'ming-test.png')));

    const entries = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].payload.prompt, JSON.stringify(jsonPrompt));
    assert.equal(entries[0].payload.size, '1024x1024');
    assert.equal(entries[0].payload.steps, 12);
    assert.equal(entries[0].payload.background, 'transparent');
    assert.equal(entries[0].payload.strength, 0.7);
    assert.deepEqual(entries[0].payload.loras, [{ name: 'style_alpha', scale: 0.75 }]);
    assert.match(entries[0].payload.image, /^data:image\/png;base64,/);
    assert.ok(entries[0].args.includes('--lora'));
    assert.ok(entries[0].args.some((a) => a.startsWith('style_alpha=') && a.endsWith('style_alpha.safetensors')));
    assert.ok(!entries[0].args.some((a) => a.includes('teacache')));
  } finally {
    if (prevEnv === undefined) delete process.env.RISRIGPT_MING_IMAGE_LORA_DIR;
    else process.env.RISRIGPT_MING_IMAGE_LORA_DIR = prevEnv;
  }
});

await test('generate_images_batch runs multiple items, chains $PREV / use_prev_output, and dedupes --lora in one gufo spawn', async () => {
  if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
  if (fs.existsSync(spawnLogFile)) fs.unlinkSync(spawnLogFile);
  const prevEnv = process.env.RISRIGPT_MING_IMAGE_LORA_DIR;
  process.env.RISRIGPT_MING_IMAGE_LORA_DIR = fakeLoraDir;
  try {
    const items = [
      buildDefaultImageParams(MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS, {
        prompt: 'Step 1 poster draft',
        size: '1024x1024',
        loras: [{ name: 'style_alpha', scale: 0.6 }],
        path: 'ai_images/batch-1.png'
      }),
      buildDefaultImageParams(MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS, {
        prompt: 'Step 2 refine typography',
        use_prev_output: true,
        strength: 0.65,
        size: '1024x1024',
        loras: ['style_alpha', { name: 'lokr_beta', scale: 0.5 }],
        path: 'ai_images/batch-2.png'
      }),
      buildDefaultImageParams(MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS, {
        prompt: 'Step 3 polish from item 0',
        image: '$ITEM_0',
        strength: 0.5,
        size: '1024x1024',
        path: 'ai_images/batch-3.png'
      })
    ];
    const args = buildDefaultImageParams(MING_GENERATE_IMAGES_BATCH_PARAM_SPECS, { items });
    const res = await runWithPolicy(policy, () => byName.generate_images_batch.handler(args));
    assert.match(res, /across 3 batch item\(s\) in one gufo session/);
    assert.ok(fs.existsSync(path.join(workdir, 'ai_images', 'batch-1.png')));
    assert.ok(fs.existsSync(path.join(workdir, 'ai_images', 'batch-2.png')));
    assert.ok(fs.existsSync(path.join(workdir, 'ai_images', 'batch-3.png')));

    const spawns = fs.readFileSync(spawnLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(spawns.length, 1, 'batch must reuse a single gufo server process');
    const loraFlagCount = spawns[0].args.filter((a) => a === '--lora').length;
    assert.equal(loraFlagCount, 2, 'must register each distinct LoRA once');
    const reqs = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(reqs.length, 3);
    assert.equal(reqs[0].payload.image, undefined);
    assert.deepEqual(reqs[0].payload.loras, [{ name: 'style_alpha', scale: 0.6 }]);
    assert.deepEqual(reqs[1].payload.loras, [{ name: 'style_alpha', scale: 1 }, { name: 'lokr_beta', scale: 0.5 }]);
    assert.equal(reqs[2].payload.loras, undefined);
    assert.match(reqs[1].payload.image, /^data:image\/png;base64,/);
    assert.match(reqs[2].payload.image, /^data:image\/png;base64,/);
  } finally {
    if (prevEnv === undefined) delete process.env.RISRIGPT_MING_IMAGE_LORA_DIR;
    else process.env.RISRIGPT_MING_IMAGE_LORA_DIR = prevEnv;
  }
});

await test('describeCall formats ming_image approval summaries cleanly', async () => {
  const dl = describeCall('ming_image__list_loras', {});
  assert.match(dl.title, /Ming-Image-0\.2-Design LoRAs/);
  const dload = describeCall('ming_image__load_lora', { lora: 'lora-lingerie', scale: 0.8 });
  assert.match(dload.title, /Ming-Image-0\.2-Design LoRA/);
  assert.equal(dload.detail, 'lora-lingerie');
  assert.equal(dload.extra, 'scale 0.8');

  const d1 = describeCall('ming_image__generate_image', {
    prompt: 'Minimalist UI landing page',
    size: '2048x2048',
    steps: 12,
    guidance_scale: 1,
    strength: 0.8,
    background: 'transparent',
    loras: [{ name: 'lora-lingerie', scale: 0.8 }]
  });
  assert.match(d1.title, /Ming-Image-0\.2-Design/);
  assert.match(d1.extra, /size 2048x2048/);
  assert.match(d1.extra, /12 steps/);
  assert.match(d1.extra, /strength 0\.8/);
  assert.match(d1.extra, /bg transparent/);
  assert.match(d1.extra, /lora-lingerie @0\.8/);

  const d2 = describeCall('ming_image__generate_images_batch', {
    items: [{ prompt: 'one' }, { prompt: 'two' }]
  });
  assert.match(d2.title, /2 images \(Ming-Image-0\.2-Design\)/);
  assert.match(d2.extra, /one GPU session/);
});

await test('generate_images_batch rejects strength < 1 without image before spawning', async () => {
  if (fs.existsSync(spawnLogFile)) fs.unlinkSync(spawnLogFile);
  const items = [
    buildDefaultImageParams(MING_GENERATE_IMAGE_BATCH_ITEM_PARAM_SPECS, {
      prompt: 'Invalid img2img item',
      strength: 0.5,
      image: null
    })
  ];
  await assert.rejects(
    () => runWithPolicy(policy, () => byName.generate_images_batch.handler({ items })),
    (err) => err instanceof PolicyError && err.message.includes('requires "image"')
  );
  assert.equal(fs.existsSync(spawnLogFile), false, 'must not spawn gufo on validation error');
});

stopAllBuiltin();
db.close();
fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(`\nMing-Image-0.2-Design: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
