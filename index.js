/**
 * dsh-video-gen — generate short AI videos from text prompts via OpenKodo's
 * /v1/videos API, directly from a DSH conversation.
 *
 * Tool: generate_video
 *   1. POST {apiBase}/v1/videos  { model, prompt, seconds, resolution }
 *   2. poll GET {apiBase}/v1/videos/{id} until completed / failed
 *   3. GET {apiBase}/v1/videos/{id}/content -> MP4 saved to outputDir
 *
 * Credential: resolved from the DSH credential store (default name
 * OPENKODO_API_KEY), falling back to the environment variable of the same name.
 * The key never appears in the prompt or in tool output.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export const name = '@local/dsh-video-gen';
export const inject = ['tools'];

const DEFAULT_API_BASE = 'https://api.openkodo.ai';
const DEFAULT_CREDENTIAL = 'OPENKODO_API_KEY';
const DEFAULT_MODEL = 'MiniMax-H3';
const DEFAULT_OUTPUT_DIR = path.join(homedir(), 'Movies', 'DSH生成视频');

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return path.join(homedir(), p.slice(2));
  return p;
}

function normalizeBase(base) {
  return String(base || DEFAULT_API_BASE).replace(/\/+$/, '');
}

async function loadDefineTool() {
  const { pathToFileURL } = await import('node:url');
  const candidates = [];
  const trySpec = (label, spec) => candidates.push({ label, spec });

  trySpec('bare @deepseek-ai/dsh-tools', '@deepseek-ai/dsh-tools');

  const override = process.env.DSH_TOOLS_PATH;
  if (override) trySpec('DSH_TOOLS_PATH', pathToFileURL(override).href);

  // Linked local bundles (link:/file: in profile) live outside the profile's
  // intercepted module layer, so the bare specifier above cannot resolve.
  // Fall back to the DSH installation's own packages, located from argv.
  const dshRoots = [];
  for (const arg of process.argv.slice(1)) {
    if (typeof arg === 'string' && (arg.endsWith('/dsh') || arg.endsWith('\\dsh')) && arg.includes('app.asar')) dshRoots.push(arg);
  }
  dshRoots.push('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh');
  for (const root of dshRoots) {
    const p = `${root}/node_modules/@deepseek-ai/dsh-tools/lib/index.js`;
    trySpec(`install ${p}`, pathToFileURL(p).href);
  }

  const failures = [];
  for (const { label, spec } of candidates) {
    try {
      const mod = await import(spec);
      if (mod?.defineTool) return mod.defineTool;
      failures.push(`${label}: no defineTool export`);
    } catch (e) {
      failures.push(`${label}: ${e?.code ?? ''} ${e?.message ?? e}`);
    }
  }
  throw new Error('cannot resolve @deepseek-ai/dsh-tools: ' + failures.join(' | '));
}

async function resolveApiKey(ctx, credentialName) {
  try {
    const credentials = ctx?.get?.('credentials') ?? ctx?.credentials;
    if (credentials && typeof credentials.resolve === 'function') {
      const hit = await credentials.resolve(credentialName);
      if (typeof hit?.value === 'string' && hit.value.length > 0) return hit.value;
    }
  } catch {
    /* fall back to env */
  }
  const env = String(process.env[credentialName] ?? '').trim();
  if (env) return env;
  throw new Error(
    `没有找到 OpenKodo API 密钥（凭据名 ${credentialName}）。请在 DSH 凭据库里配置 ${credentialName}，或设置同名环境变量。`,
  );
}

function sanitizeFileName(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function errorMessageOf(body) {
  if (!body) return '';
  if (typeof body === 'string') return body.slice(0, 500);
  const e = body.error;
  if (e) {
    if (typeof e === 'string') return e;
    return e.message || e.code || JSON.stringify(e).slice(0, 500);
  }
  return body.message || body.detail || body.failure_reason || JSON.stringify(body).slice(0, 500);
}

async function readError(res) {
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* ignore */
  }
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  const msg = errorMessageOf(body);
  const hint =
    res.status === 401 ? '（API 密钥无效或已撤销）'
      : res.status === 402 ? '（OpenKodo 余额不足）'
        : res.status === 403 ? '（该模型不在当前订阅内）'
          : res.status === 404 ? '（模型或接口不存在）'
            : res.status === 429 ? '（限流或并发上限）'
              : '';
  return `OpenKodo 返回 ${res.status}${hint}${msg ? `：${msg}` : ''}`;
}

function pickJob(body) {
  if (!body || typeof body !== 'object') return null;
  const job = (body.data && typeof body.data === 'object' && !Array.isArray(body.data)) ? body.data : body;
  return job ?? null;
}

async function generateVideo(ctx, args, settings, signal) {
  const prompt = String(args?.prompt ?? '').trim();
  if (!prompt) throw new Error('prompt 不能为空');
  const model = String(args?.model ?? settings.defaultModel).trim() || settings.defaultModel;
  const seconds = Number.isFinite(Number(args?.seconds)) && Number(args.seconds) > 0
    ? String(Math.round(Number(args.seconds)))
    : '5';
  const resolution = String(args?.resolution ?? '768P').trim() || '768P';
  const key = await resolveApiKey(ctx, settings.credentialName);

  const headers = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  };

  // 1. submit
  const submitRes = await fetch(`${settings.apiBase}/v1/videos`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model, prompt, seconds, resolution }),
    signal,
  });
  if (!submitRes.ok) throw new Error(await readError(submitRes));
  const submitBody = await submitRes.json().catch(() => null);
  const job = pickJob(submitBody);
  const jobId = job?.id ?? submitBody?.id;
  if (!jobId) throw new Error(`OpenKodo 没有返回任务 id：${JSON.stringify(submitBody).slice(0, 300)}`);

  // 2. poll
  const deadline = Date.now() + settings.pollTimeoutMs;
  let status = String(job?.status ?? 'queued');
  let lastBody = submitBody;
  const finished = new Set(['completed', 'succeeded', 'success', 'done']);
  const failedStates = new Set(['failed', 'failure', 'cancelled', 'canceled', 'error']);
  let pollCount = 0;
  while (true) {
    if (finished.has(status)) break;
    if (failedStates.has(status)) {
      const m = errorMessageOf(pickJob(lastBody)?.error ?? lastBody);
      throw new Error(`视频生成失败（${status}）：${m}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`等待视频生成超时（${Math.round(settings.pollTimeoutMs / 1000)} 秒），任务 ${jobId} 仍在 ${status}；稍后可到 OpenKodo 控制台查看`);
    }
    await new Promise((resolve) => setTimeout(resolve, settings.pollIntervalMs));
    if (signal?.aborted) throw new Error('已取消');
    pollCount += 1;
    const pollRes = await fetch(`${settings.apiBase}/v1/videos/${encodeURIComponent(jobId)}`, { headers, signal });
    if (!pollRes.ok) throw new Error(await readError(pollRes));
    lastBody = await pollRes.json().catch(() => null);
    const current = pickJob(lastBody);
    status = String(current?.status ?? status);
  }

  // 3. download
  const contentRes = await fetch(`${settings.apiBase}/v1/videos/${encodeURIComponent(jobId)}/content`, { headers, signal });
  if (!contentRes.ok) throw new Error(await readError(contentRes));
  const buffer = Buffer.from(await contentRes.arrayBuffer());
  if (buffer.length === 0) throw new Error('下载到的视频内容为空');

  await mkdir(settings.outputDir, { recursive: true });
  const base = sanitizeFileName(args?.name) || `${model.replace(/[^A-Za-z0-9._-]+/g, '-')}-${timestamp()}-${String(jobId).slice(0, 8)}`;
  const fileName = base.toLowerCase().endsWith('.mp4') ? base : `${base}.mp4`;
  let filePath = path.join(settings.outputDir, fileName);
  if (buffer.length < 100) throw new Error(`下载内容不像视频（${buffer.length} 字节）`);
  // avoid overwriting an existing file
  let n = 1;
  while (await fileExists(filePath)) {
    filePath = path.join(settings.outputDir, fileName.replace(/\.mp4$/i, `-${n}.mp4`));
    n += 1;
  }
  await writeFile(filePath, buffer);

  const elapsedSec = Math.max(1, Math.round((Date.now() - (deadline - settings.pollTimeoutMs)) / 1000));
  const text = [
    `视频已生成：${filePath}`,
    `模型 ${model} · ${seconds} 秒 · ${resolution} · ${(buffer.length / 1024 / 1024).toFixed(1)} MB · 用时约 ${elapsedSec} 秒`,
    `任务 ${jobId}（轮询 ${pollCount} 次）。可以把绝对路径直接给用户，或用 present 工具交付；本地文件可直接拖进剪映。`,
  ].join('\n');

  return {
    text,
    path: filePath,
    jobId: String(jobId),
    model,
    seconds: Number(seconds),
    resolution,
    bytes: buffer.length,
  };
}

async function fileExists(p) {
  try {
    const { access } = await import('node:fs/promises');
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export async function apply(ctx, config = {}) {
  const settings = {
    apiBase: normalizeBase(config?.apiBase),
    credentialName: String(config?.credentialName || DEFAULT_CREDENTIAL),
    defaultModel: String(config?.defaultModel || DEFAULT_MODEL),
    outputDir: expandHome(String(config?.outputDir || DEFAULT_OUTPUT_DIR)),
    pollIntervalMs: Number(config?.pollIntervalMs) > 0 ? Number(config.pollIntervalMs) : 5000,
    pollTimeoutMs: Number(config?.pollTimeoutMs) > 0 ? Number(config.pollTimeoutMs) : 900000,
  };

  let defineTool;
  try {
    defineTool = await loadDefineTool();
  } catch (e) {
    try {
      ctx?.logger?.error?.(`[dsh-video-gen] failed to load @deepseek-ai/dsh-tools: ${e?.message ?? e}`);
    } catch { /* ignore */ }
    return () => {};
  }

  const tool = defineTool({
    name: 'generate_video',
    description: [
      'Generate a short AI video from a text prompt through OpenKodo\'s /v1/videos API and save it as an MP4 on this machine.',
      'Submits a job, polls it until completed (usually 1–5 minutes for a 5 s clip), downloads the MP4 into the output folder and returns its absolute path.',
      '',
      'When to use: only when the user asks to generate / make / 生成 / 出一条 video clip, 即梦-style AI video, a shot, b-roll or an ad scene from text.',
      'Not for understanding an existing video file — use video_storyboard / video_probe for that.',
      '',
      'Prompt tips: write one shot per call. Describe subject, action, environment, camera move/angle, lighting and look; one clear action per 5 s. Put any spoken words in quotes with a language tag, e.g. 她说："<d>[zh] 这条金条多少钱？</d>". Avoid asking the model to render on-screen text / subtitles / logos (they come out garbled) — add titles later in 剪映.',
      'Models: MiniMax-H3 (default, text-to-video), MiniMax-H3-Highspeed, MiniMax-H3-Max, kling-3.0, kling-3.0-turbo, happyhorse-1.1-t2v, viduq3, viduq3-pro, viduq3-turbo, wan3.0-video, wan3.0-video-prime (some "i2v"/"r2v" variants expect a reference image, not supported by this text-only tool).',
      'Cost: billed by OpenKodo per second of output at the vendor price; the job is charged when accepted and refunded automatically if it fails. Typical clips are 5 s at 768P (MiniMax-H3 supports 768P and 2K, 4–15 s) — confirm the model, duration and resolution with the user before generating if they have not said.',
      '',
      'After success: give the user the returned path (or call present with it) and tell them the file can be dropped straight into 剪映.',
    ].join('\n'),
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: 'Full text description of the shot to generate: subject, action, environment, camera, lighting, style.',
      },
      model: {
        type: 'string',
        description: 'OpenKodo video model id. Defaults to the plugin config (MiniMax-H3).',
      },
      seconds: {
        type: 'integer',
        description: 'Clip length in seconds (default 5; most models accept 5 or 10).',
      },
      resolution: {
        type: 'string',
        description: 'Output resolution: MiniMax-H3 supports "768P" and "2K" (default 768P). A resolution the model does not offer is billed at the next tier up; "720p" on MiniMax-H3 is rejected.',
      },
      name: {
        type: 'string',
        description: 'Optional output file name (without path). Defaults to <model>-<timestamp>-<jobid>.mp4 in the plugin output folder.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true, description: 'Summary text shown to the model.' },
          path: { type: 'string', required: true, description: 'Absolute path of the saved MP4.' },
          jobId: { type: 'string', required: true },
          model: { type: 'string', required: true },
          seconds: { type: 'number', required: true },
          resolution: { type: 'string', required: true },
          bytes: { type: 'number', required: true },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: value.text }];
      },
    },
    timeoutMs: 900000,
    isConcurrencySafe() {
      return true;
    },
    async execute(args) {
      return generateVideo(ctx, args, settings);
    },
  });

  const dispose = ctx.tools.register(tool);
  return () => dispose?.();
}
