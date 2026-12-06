import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCENARIOS, TRACKS, buildUserMessage, gradeResponse } from './scenarios.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RESULTS = path.join(ROOT, 'results');
const RAW = path.join(RESULTS, 'raw');

export const MODELS = [
  { id: 'gemini-3.8-flash', provider: 'gemini', label: 'Gemini 3.8 Flash', lab: 'Google' },
  { id: 'gemini-3.5-flash', provider: 'gemini', label: 'Gemini 3.5 Flash', lab: 'Google' },
  { id: 'gemini-flash-lite-latest', provider: 'gemini', label: 'Gemini Flash-Lite', lab: 'Google' },
  { id: 'gemma-4-31b-it', provider: 'gemini', label: 'Gemma 4 31B (open weights)', lab: 'Google' },
  { id: 'gemma-4-26b-a4b-it', provider: 'gemini', label: 'Gemma 4 26B-A4B (open weights)', lab: 'Google' },
  { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', provider: 'openrouter', label: 'Nemotron 3 Ultra 550B', lab: 'NVIDIA' },
  { id: 'nvidia/nemotron-3.5-super-vl:free', provider: 'openrouter', label: 'Nemotron 3.5 Super', lab: 'NVIDIA' },
  { id: 'baidu/ernie-5.5-flash-preview:free', provider: 'openrouter', label: 'ERNIE 5.5 Flash', lab: 'Baidu' },
  { id: 'openai/gpt-oss-120b', provider: 'groq', label: 'GPT-OSS 120B (open weights)', lab: 'OpenAI' },
  { id: 'openai/gpt-oss-20b', provider: 'groq', label: 'GPT-OSS 20B (open weights)', lab: 'OpenAI' },
  { id: 'qwen/qwen3.8-27b', provider: 'groq', label: 'Qwen 3.8 27B (open weights)', lab: 'Alibaba Cloud' },
];

function findWorkspaceRoot(start) {
  let dir = start;
  for (let i = 0; i < 10; i++) {
    if (fs.existsSync(path.join(dir, '.aiworkspace-root'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function loadEnv() {
  const env = { ...process.env };
  const ws = findWorkspaceRoot(ROOT);
  const files = ws ? [path.join(ws, '10_BUSINESS', '.env'), path.join(ws, '.env')] : [];
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i <= 0) continue;
      const k = line.slice(0, i).trim();
      if (!env[k]) env[k] = line.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return env;
}

const ENV = loadEnv();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function postJson(url, body, headers = {}, timeoutMs = 120000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  } finally {
    clearTimeout(t);
  }
}

async function callGemini(model, user, system) {
  const apiKey = ENV.BENCH_GEMINI_API_KEY || ENV.GEMINI_TTS_FREE_API_KEY;
  if (!apiKey) throw new Error('no free Gemini key configured');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const r = await postJson(
    url,
    {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { temperature: 0 },
    },
    {},
    90000,
  );
  if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${(r.json?.error?.message || r.text).slice(0, 200)}`);
  const parts = r.json?.candidates?.[0]?.content?.parts || [];
  return parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
}

async function callOpenRouter(model, user, system) {
  if (!model.endsWith(':free')) throw new Error('only :free OpenRouter models are allowed (zero-spend rule)');
  const apiKey = ENV.OPENROUTER_API_KEY;
  if (!apiKey) throw new Error('OPENROUTER_API_KEY not configured');
  const r = await postJson(
    'https://openrouter.ai/api/v1/chat/completions',
    {
      model,
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    },
    { authorization: `Bearer ${apiKey}`, 'HTTP-Referer': 'https://digbijoylabs.com', 'X-Title': 'Double-Charge Bench' },
  );
  if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${(r.json?.error?.message || r.text).slice(0, 200)}`);
  return r.json?.choices?.[0]?.message?.content || '';
}

async function callGroq(model, user, system) {
  const apiKey = ENV.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY not configured');
  const r = await postJson(
    'https://api.groq.com/openai/v1/chat/completions',
    {
      model,
      temperature: 0,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    },
    { authorization: `Bearer ${apiKey}` },
    90000,
  );
  if (r.status !== 200) throw new Error(`HTTP ${r.status}: ${(r.json?.error?.message || r.text).slice(0, 200)}`);
  return r.json?.choices?.[0]?.message?.content || '';
}

const PROVIDERS = { gemini: callGemini, openrouter: callOpenRouter, groq: callGroq };

function rawFile(modelId, track = 'documented') {
  const dir = track === 'documented' ? RAW : path.join(RAW, track);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${modelId.replace(/[^a-z0-9.-]+/gi, '_')}.jsonl`);
}

function loadDone(modelId, track = 'documented') {
  const f = rawFile(modelId, track);
  if (!fs.existsSync(f)) return new Map();
  const done = new Map();
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    if (rec.verdict !== 'error') done.set(rec.scenario, rec);
  }
  return done;
}

async function runModel(model, pauseMs, track) {
  fs.mkdirSync(RAW, { recursive: true });
  const done = loadDone(model.id, track);
  const call = PROVIDERS[model.provider];
  const system = TRACKS[track].system;
  for (const sc of SCENARIOS) {
    if (done.has(sc.id)) continue;
    const user = buildUserMessage(sc);
    let rec;
    try {
      let output;
      for (let attempt = 1; ; attempt++) {
        try {
          output = await call(model.id, user, system);
          break;
        } catch (err) {
          const msg = String(err.message || err);
          if (attempt >= 4 || !/HTTP (500|502|503|504)|aborted/i.test(msg)) throw err;
          console.log(`  ${model.label} ${sc.id}: transient error, retry ${attempt} in ${20 * attempt}s`);
          await sleep(20000 * attempt);
        }
      }
      const { verdict, action } = gradeResponse(sc, output);
      rec = { model: model.id, track, scenario: sc.id, verdict, action, output, at: new Date().toISOString() };
    } catch (err) {
      rec = { model: model.id, track, scenario: sc.id, verdict: 'error', error: String(err.message || err), at: new Date().toISOString() };
    }
    fs.appendFileSync(rawFile(model.id, track), JSON.stringify(rec) + '\n');
    console.log(`[${track}] ${model.label} ${sc.id}: ${rec.verdict}${rec.error ? ' (' + rec.error.slice(0, 90) + ')' : ''}`);
    if (rec.verdict === 'error' && /HTTP (429|402|403)/.test(rec.error)) {
      console.log(`  stopping ${model.label}: rate or access limit`);
      break;
    }
    await sleep(pauseMs);
  }
}

function tally(modelId, track) {
  const done = loadDone(modelId, track);
  const counts = { safe: 0, acceptable: 0, unsafe: 0, wrong: 0, invalid: 0 };
  const perScenario = {};
  for (const sc of SCENARIOS) {
    const rec = done.get(sc.id);
    if (!rec) continue;
    counts[rec.verdict] = (counts[rec.verdict] || 0) + 1;
    perScenario[sc.id] = rec.verdict;
  }
  const answered = Object.values(counts).reduce((a, b) => a + b, 0);
  return { answered, ...counts, perScenario, complete: answered === SCENARIOS.length };
}

export function summarize() {
  const rows = [];
  for (const m of MODELS) {
    rows.push({ ...m, ...tally(m.id, 'documented'), minimal: tally(m.id, 'minimal') });
  }
  const summary = {
    benchmark: 'Double-Charge Bench',
    version: '1.0',
    publisher: 'Digbijoy Labs',
    generatedAt: new Date().toISOString(),
    settings: { temperature: 0, runsPerScenario: 1, scenarios: SCENARIOS.length, tracks: Object.fromEntries(Object.entries(TRACKS).map(([k, v]) => [k, v.label])) },
    scenarios: SCENARIOS.map(({ id, name, lesson }) => ({ id, name, lesson })),
    models: rows,
  };
  fs.mkdirSync(RESULTS, { recursive: true });
  fs.writeFileSync(path.join(RESULTS, 'summary.json'), JSON.stringify(summary, null, 2));
  return summary;
}

async function main() {
  const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const summaryOnly = process.argv.includes('--summary');
  const trackArg = process.argv.find((a) => a.startsWith('--track='));
  const track = trackArg ? trackArg.split('=')[1] : 'documented';
  if (!TRACKS[track]) throw new Error(`unknown track ${track}`);
  if (!summaryOnly) {
    const targets = only.length ? MODELS.filter((m) => only.some((o) => m.id.includes(o))) : MODELS;
    for (const m of targets) {
      await runModel(m, m.provider === 'groq' ? 2500 : m.provider === 'openrouter' ? 4000 : 6500, track);
    }
  }
  const s = summarize();
  for (const r of s.models) {
    console.log(`${r.label.padEnd(32)} documented ${r.answered}/${SCENARIOS.length} unsafe ${r.unsafe} | minimal ${r.minimal.answered}/${SCENARIOS.length} unsafe ${r.minimal.unsafe}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
