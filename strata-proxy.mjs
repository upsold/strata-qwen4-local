import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LISTEN_HOST = process.env.STRATA_PROXY_HOST || '127.0.0.1';
const LISTEN_PORT = Number(process.env.STRATA_PROXY_PORT || 8080);
const UPSTREAM_HOST = process.env.STRATA_UPSTREAM_HOST || '127.0.0.1';
const UPSTREAM_PORT = Number(process.env.STRATA_UPSTREAM_PORT || 8081);

const WSL_DISTRO = process.env.STRATA_WSL_DISTRO || 'Ubuntu';
const WSL_USER = (process.env.STRATA_WSL_USER || '').trim();
const OLLAMA_KEEP = new Set(
  (process.env.STRATA_OLLAMA_KEEP_MODELS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

// 2-stage auto-sleep:
//   Stage 1 (default 5 min idle): stop Strata engine -> frees 100% GPU VRAM, keeps WSL2 warm for ~12-16s wakes.
//   Stage 2 (default 30 min total idle): terminate WSL2 distro -> frees system RAM too.
const VRAM_IDLE_MS =
  Number(process.env.STRATA_VRAM_IDLE_SECONDS || process.env.STRATA_IDLE_SECONDS || 300) * 1000;
const WSL_IDLE_MS = Math.max(
  VRAM_IDLE_MS,
  Number(process.env.STRATA_WSL_IDLE_SECONDS || 1800) * 1000
);
const LOG_PATH = process.env.STRATA_LOG_PATH || path.join(__dirname, 'strata-proxy.log');

const DEFAULT_MODEL_KEY = process.env.STRATA_DEFAULT_MODEL || 'qwen4-35b-a3b-gsq-rco-iq3_xxs';

const MODELS = {
  'qwen4-35b-a3b-gsq-rco-iq3_xxs': {
    id: 'qwen4-35b-a3b-gsq-rco-iq3_xxs',
    preset: 'Qwen4-IQ3-DFlash2',
    upstreamModel: 'qwen4-35b-a3b-gsq-rco-iq3_xxs',
    context: 65536,
    output: 65528,
    inputModalities: ['text'],
  },
  'qwen4-35b-a3b-gsq-rco-iq3_xxs-vision': {
    id: 'qwen4-35b-a3b-gsq-rco-iq3_xxs-vision',
    preset: 'Qwen4-IQ3-Vision-DFlash2',
    upstreamModel: 'qwen4-35b-a3b-gsq-rco-iq3_xxs',
    context: 65536,
    output: 65528,
    inputModalities: ['text', 'image'],
  },
  'qwen4-35b-a3b-gsq-rco-iq3_xxs-abliterated': {
    id: 'qwen4-35b-a3b-gsq-rco-iq3_xxs-abliterated',
    preset: 'Qwen4-IQ3-Abliterated-DFlash2',
    upstreamModel: 'qwen4-35b-a3b-custom-gsq-rco-iq3-xxs-abliterated',
    context: 65536,
    output: 65528,
    inputModalities: ['text'],
  },
};

const MODEL_ALIASES = {
  'qwen4-35b-a3b-gsq-rco-iq3_xxs': 'qwen4-35b-a3b-gsq-rco-iq3_xxs',
  'qwen4-35b-a3b-gsq-rco-iq3_xxs-vision': 'qwen4-35b-a3b-gsq-rco-iq3_xxs-vision',
  'qwen4-35b-a3b-gsq-rco-iq3_xxs-abliterated': 'qwen4-35b-a3b-gsq-rco-iq3_xxs-abliterated',
  'qwen4-35b-a3b-custom-gsq-rco-iq3-xxs-abliterated': 'qwen4-35b-a3b-gsq-rco-iq3_xxs-abliterated',
};

// States: 'sleeping' (0 VRAM, WSL off) | 'warm' (0 VRAM, WSL warm) | 'starting' | 'swapping' | 'running' | 'stopping'
let state = 'sleeping';
let activeModelKey = null;
let keeperProc = null;
let wslWarmProc = null;
let transitionPromise = null;
let activeInFlight = 0;
let waitingRequests = 0;
let lastActivityAt = 0;
let vramIdleTimer = null;
let wslIdleTimer = null;

function wslPrefixArgs() {
  const args = ['-d', WSL_DISTRO];
  if (WSL_USER) args.push('-u', WSL_USER);
  args.push('--');
  return args;
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_PATH, line, 'utf8');
  } catch {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function runCmd(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function resolveModelKey(requested) {
  if (!requested || typeof requested !== 'string') return DEFAULT_MODEL_KEY;
  const trimmed = requested.trim();
  if (MODEL_ALIASES[trimmed]) return MODEL_ALIASES[trimmed];
  const low = trimmed.toLowerCase();
  for (const [alias, key] of Object.entries(MODEL_ALIASES)) {
    if (alias.toLowerCase() === low) return key;
  }
  if (low.includes('vision') || low.includes('vl') || low.includes('mmproj')) {
    return 'qwen4-35b-a3b-gsq-rco-iq3_xxs-vision';
  }
  if (low.includes('ablit') || low.includes('uncens')) {
    return 'qwen4-35b-a3b-gsq-rco-iq3_xxs-abliterated';
  }
  return DEFAULT_MODEL_KEY;
}

function fetchUpstreamModelIds() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: UPSTREAM_HOST, port: UPSTREAM_PORT, path: '/v1/models', timeout: 2000 },
      (res) => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const ids = Array.isArray(parsed?.data) ? parsed.data.map((m) => m?.id).filter(Boolean) : [];
            resolve(ids);
          } catch {
            resolve([]);
          }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

function clearIdleTimers() {
  if (vramIdleTimer) {
    clearTimeout(vramIdleTimer);
    vramIdleTimer = null;
  }
  if (wslIdleTimer) {
    clearTimeout(wslIdleTimer);
    wslIdleTimer = null;
  }
}

function ensureWslWarmKeeper() {
  if (wslWarmProc && wslWarmProc.exitCode === null) return;
  const proc = spawn('wsl.exe', [...wslPrefixArgs(), 'sleep', 'infinity'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  wslWarmProc = proc;
  proc.on('exit', () => {
    if (wslWarmProc === proc) {
      wslWarmProc = null;
      if (state === 'warm') {
        state = 'sleeping';
        clearIdleTimers();
        lastActivityAt = 0;
        log('WSL warm keeper exited externally -> state is now sleeping.');
      }
    }
  });
}

function killWslWarmKeeper() {
  if (wslWarmProc) {
    const proc = wslWarmProc;
    wslWarmProc = null;
    try {
      proc.kill();
    } catch {}
  }
}

function scheduleWslDeepSleep() {
  if (wslIdleTimer) {
    clearTimeout(wslIdleTimer);
    wslIdleTimer = null;
  }
  if (activeInFlight > 0 || waitingRequests > 0) return;
  if (state !== 'warm' && state !== 'running') return;
  const elapsed = lastActivityAt ? Date.now() - lastActivityAt : 0;
  const delayMs = Math.max(1000, WSL_IDLE_MS - elapsed);
  wslIdleTimer = setTimeout(() => {
    if (activeInFlight === 0 && waitingRequests === 0 && (state === 'warm' || state === 'running')) {
      log(`Idle for ${WSL_IDLE_MS / 1000}s total -> Stage 2 deep sleep (terminating WSL2 to free RAM)`);
      sleepStrata('deep').catch((e) => log(`Deep sleep error: ${e?.message || e}`));
    }
  }, delayMs);
}

function scheduleIdleShutdown() {
  clearIdleTimers();
  if (activeInFlight > 0 || waitingRequests > 0) return;
  if (state === 'running') {
    lastActivityAt = Date.now();
    vramIdleTimer = setTimeout(() => {
      if (activeInFlight === 0 && waitingRequests === 0 && state === 'running') {
        log(`Idle for ${VRAM_IDLE_MS / 1000}s -> Stage 1 sleep (freeing 100% GPU VRAM, keeping WSL2 warm)`);
        sleepStrata('vram').catch((e) => log(`VRAM sleep error: ${e?.message || e}`));
      }
    }, VRAM_IDLE_MS);
    scheduleWslDeepSleep();
  } else if (state === 'warm') {
    if (!lastActivityAt) lastActivityAt = Date.now();
    scheduleWslDeepSleep();
  }
}

async function stopOllamaModels() {
  const ps = await runCmd('ollama', ['ps'], 4000);
  if (!ps.ok) return;
  const lines = ps.stdout.split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const name = line.split(/\s+/)[0];
    if (name && !OLLAMA_KEEP.has(name)) {
      log(`Stopping Ollama model ${name} to free VRAM for Strata`);
      await runCmd('ollama', ['stop', name], 8000);
    }
  }
}

async function stopCurrentStrataOnly(presetName) {
  const presetArg = presetName ? `--preset "${presetName}"` : '';
  await runCmd(
    'wsl.exe',
    [
      ...wslPrefixArgs(),
      'bash',
      '-c',
      `export PATH="$HOME/.local/bin:$PATH"; strata launch --stop ${presetArg} || strata launch --stop || true`,
    ],
    15000
  );
  if (keeperProc) {
    const proc = keeperProc;
    keeperProc = null;
    try {
      proc.kill();
    } catch {}
  }
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const ids = await fetchUpstreamModelIds();
    if (ids === null) break;
    await sleep(300);
  }
}

async function waitForInFlightDrain(maxMs = 120_000) {
  const deadline = Date.now() + maxMs;
  while (activeInFlight > 0 && Date.now() < deadline) {
    await sleep(100);
  }
}

async function ensureModelAwake(targetKey) {
  const target = MODELS[targetKey] || MODELS[DEFAULT_MODEL_KEY];

  while (true) {
    if (!transitionPromise && state === 'running' && activeModelKey === target.id) {
      const ids = await fetchUpstreamModelIds();
      if (ids !== null && (ids.length === 0 || ids.includes(target.upstreamModel))) {
        return target;
      }
    }

    if (transitionPromise) {
      await transitionPromise.catch(() => {});
      continue;
    }

    transitionPromise = (async () => {
      clearIdleTimers();

      const wasWarm = state === 'warm';
      const isSwap = activeModelKey !== null && activeModelKey !== target.id;
      if (isSwap) {
        log(`Hot-swapping Strata from "${activeModelKey}" -> "${target.id}" (waiting for ${activeInFlight} in-flight)...`);
        await waitForInFlightDrain();
        state = 'swapping';
        const prevPreset = MODELS[activeModelKey]?.preset || null;
        ensureWslWarmKeeper();
        await stopCurrentStrataOnly(prevPreset);
        activeModelKey = null;
      } else {
        state = 'starting';
        const existingIds = await fetchUpstreamModelIds();
        if (existingIds !== null) {
          log(`Stopping unexpected upstream (${existingIds.join(', ')}) before launching "${target.preset}"...`);
          ensureWslWarmKeeper();
          await stopCurrentStrataOnly(null);
        }
      }

      const t0 = Date.now();
      log(`Launching Strata preset "${target.preset}" (model "${target.id}", wake=${wasWarm ? 'warm' : isSwap ? 'swap' : 'cold'}) on port ${UPSTREAM_PORT}...`);
      await stopOllamaModels();

      const bashCmd = `export PATH="$HOME/.local/bin:$PATH"; strata launch --preset "${target.preset}" --port ${UPSTREAM_PORT} --no-tui --yes --restart && exec sleep infinity`;
      const proc = spawn('wsl.exe', [...wslPrefixArgs(), 'bash', '-c', bashCmd], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      keeperProc = proc;

      proc.stdout.on('data', (d) => {
        const s = d.toString().trim();
        if (s) log(`[wsl:out] ${s.slice(0, 300)}`);
      });
      proc.stderr.on('data', (d) => {
        const s = d.toString().trim();
        if (s) log(`[wsl:err] ${s.slice(0, 300)}`);
      });
      proc.on('exit', (code) => {
        log(`WSL keeper exited (code=${code})`);
        if (keeperProc === proc) {
          keeperProc = null;
          if (state === 'running') {
            state = wslWarmProc ? 'warm' : 'sleeping';
            activeModelKey = null;
            scheduleIdleShutdown();
          }
        }
      });

      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        const ids = await fetchUpstreamModelIds();
        if (ids !== null && (ids.length === 0 || ids.includes(target.upstreamModel))) {
          activeModelKey = target.id;
          state = 'running';
          const secs = ((Date.now() - t0) / 1000).toFixed(1);
          log(`Strata preset "${target.preset}" is awake in ${secs}s and serving (${ids.join(', ') || target.upstreamModel})!`);
          return;
        }
        if (keeperProc !== proc) {
          state = wslWarmProc ? 'warm' : 'sleeping';
          activeModelKey = null;
          throw new Error(`Strata WSL launcher for "${target.preset}" exited before becoming ready`);
        }
        await sleep(500);
      }

      await sleepStrataInner('deep');
      throw new Error(`Timed out waiting for Strata preset "${target.preset}" to start`);
    })();

    try {
      await transitionPromise;
      return target;
    } finally {
      transitionPromise = null;
    }
  }
}

async function sleepStrataInner(stage = 'deep') {
  clearIdleTimers();
  const prevPreset = activeModelKey ? MODELS[activeModelKey]?.preset : null;
  state = 'stopping';

  if (stage === 'vram') {
    log('Stage 1 sleep: stopping Strata engine to free 100% GPU VRAM (keeping WSL2 warm)...');
    ensureWslWarmKeeper();
    await stopCurrentStrataOnly(prevPreset);
    activeModelKey = null;
    state = 'warm';
    if (!lastActivityAt) lastActivityAt = Date.now();
    scheduleWslDeepSleep();
    log('Stage 1 complete: GPU VRAM is 100% free, WSL2 stays warm for fast resume.');
    return;
  }

  log('Stage 2 deep sleep: stopping Strata and terminating WSL2 to free GPU VRAM + WSL RAM...');
  await stopCurrentStrataOnly(prevPreset);
  killWslWarmKeeper();
  await runCmd('wsl.exe', ['--terminate', WSL_DISTRO], 15000);

  activeModelKey = null;
  state = 'sleeping';
  lastActivityAt = 0;
  log('Stage 2 complete: Strata stopped and WSL2 terminated. GPU VRAM and WSL RAM are 100% free.');
}

async function sleepStrata(stage = 'deep') {
  if (transitionPromise) {
    await transitionPromise.catch(() => {});
  }
  if (stage === 'vram') {
    if (state === 'warm' || state === 'sleeping') return;
  } else {
    if (state === 'sleeping' && !keeperProc && !wslWarmProc && activeModelKey === null) return;
  }
  transitionPromise = sleepStrataInner(stage);
  try {
    await transitionPromise;
  } finally {
    transitionPromise = null;
  }
}

function syntheticModelsResponse() {
  const now = Math.floor(Date.now() / 1000);
  const data = Object.values(MODELS).map((m) => ({
    id: m.id,
    object: 'model',
    created: now,
    owned_by: 'strata',
    status: { value: state === 'running' && activeModelKey === m.id ? 'loaded' : state === 'warm' ? 'warm' : 'sleeping' },
    max_model_len: m.context,
    context_length: m.context,
    max_context_length: m.context,
    limit: { context: m.context, output: m.output },
    architecture: { input_modalities: m.inputModalities, output_modalities: ['text'] },
  }));
  return JSON.stringify({ object: 'list', data });
}

function proxyRequest(req, res, bodyBuf) {
  const headers = { ...req.headers, host: `${UPSTREAM_HOST}:${UPSTREAM_PORT}` };
  if (bodyBuf) headers['content-length'] = String(bodyBuf.length);

  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    activeInFlight = Math.max(0, activeInFlight - 1);
    scheduleIdleShutdown();
  };

  const upReq = http.request(
    {
      host: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      method: req.method,
      path: req.url,
      headers,
      timeout: 600_000,
    },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
      upRes.on('end', done);
      upRes.on('error', done);
      res.on('close', done);
    }
  );

  upReq.on('error', (err) => {
    done();
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Strata proxy upstream error: ${err.message}` } }));
    } else {
      res.end();
    }
  });

  req.on('close', () => {
    if (!res.writableEnded) {
      upReq.destroy();
    }
  });

  if (bodyBuf) upReq.write(bodyBuf);
  upReq.end();
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://${LISTEN_HOST}:${LISTEN_PORT}`);
  const urlPath = parsedUrl.pathname;

  // Control & lightweight probe endpoints (never wake the GPU)
  if (urlPath === '/_status') {
    const now = Date.now();
    const idleFree = activeInFlight === 0 && waitingRequests === 0 && lastActivityAt > 0;
    const vramSleepIn =
      state === 'running' && idleFree ? Math.max(0, Math.round((VRAM_IDLE_MS - (now - lastActivityAt)) / 1000)) : null;
    const deepSleepIn =
      (state === 'running' || state === 'warm') && idleFree
        ? Math.max(0, Math.round((WSL_IDLE_MS - (now - lastActivityAt)) / 1000))
        : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        state,
        activeModel: activeModelKey,
        activePreset: activeModelKey ? MODELS[activeModelKey]?.preset : null,
        models: Object.keys(MODELS),
        inFlight: activeInFlight,
        waiting: waitingRequests,
        vramIdleTimeoutSeconds: VRAM_IDLE_MS / 1000,
        wslIdleTimeoutSeconds: WSL_IDLE_MS / 1000,
        vramSleepInSeconds: vramSleepIn,
        deepSleepInSeconds: deepSleepIn,
      })
    );
    return;
  }

  if (urlPath === '/_sleep' && (req.method === 'POST' || req.method === 'GET')) {
    const stageParam = (parsedUrl.searchParams.get('stage') || 'deep').toLowerCase();
    const stage = stageParam === 'vram' || stageParam === 'warm' || stageParam === '1' ? 'vram' : 'deep';
    await sleepStrata(stage);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: state, stage }));
    return;
  }

  if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/v1/health')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', state, activeModel: activeModelKey }));
    return;
  }

  if (req.method === 'GET' && (urlPath === '/v1/models' || urlPath === '/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(syntheticModelsResponse());
    return;
  }

  // Buffer request body before waking/swapping Strata so nothing is dropped
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  let bodyBuf = Buffer.concat(chunks);

  let targetKey = activeModelKey || DEFAULT_MODEL_KEY;
  let parsedJson = null;
  if (bodyBuf.length > 0 && bodyBuf[0] === 0x7b) {
    try {
      parsedJson = JSON.parse(bodyBuf.toString('utf8'));
      if (parsedJson && typeof parsedJson.model === 'string') {
        targetKey = resolveModelKey(parsedJson.model);
      }
    } catch {}
  }

  waitingRequests += 1;
  clearIdleTimers();

  try {
    const target = await ensureModelAwake(targetKey);
    if (parsedJson && parsedJson.model !== target.upstreamModel) {
      parsedJson.model = target.upstreamModel;
      bodyBuf = Buffer.from(JSON.stringify(parsedJson), 'utf8');
    }
    waitingRequests = Math.max(0, waitingRequests - 1);
    activeInFlight += 1;
    clearIdleTimers();
    proxyRequest(req, res, bodyBuf);
  } catch (err) {
    waitingRequests = Math.max(0, waitingRequests - 1);
    scheduleIdleShutdown();
    log(`Wake/swap failed: ${err?.message || err}`);
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Failed to wake Strata: ${err?.message || err}` } }));
  }
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  log(
    `Strata Auto-Sleep Multi-Model Proxy listening on http://${LISTEN_HOST}:${LISTEN_PORT} -> upstream :${UPSTREAM_PORT} ` +
      `(distro: ${WSL_DISTRO}; models: ${Object.keys(MODELS).join(', ')}; Stage1 VRAM sleep: ${VRAM_IDLE_MS / 1000}s; Stage2 WSL sleep: ${WSL_IDLE_MS / 1000}s)`
  );
});

process.on('SIGINT', async () => {
  await sleepStrata('deep');
  process.exit(0);
});
process.on('SIGTERM', async () => {
  await sleepStrata('deep');
  process.exit(0);
});
