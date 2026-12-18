const express = require('express');
const multer = require('multer');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const COMFY = process.env.COMFY_URL || 'http://127.0.0.1:8188';
const HISTORY_DIR = path.join(__dirname, 'history');
const HISTORY_INDEX = path.join(HISTORY_DIR, 'index.json');
fs.mkdirSync(HISTORY_DIR, { recursive: true });

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const wfCache = {};
function loadWorkflow(name) {
  if (!wfCache[name]) {
    wfCache[name] = JSON.parse(fs.readFileSync(path.join(__dirname, name), 'utf8'));
  }
  return JSON.parse(JSON.stringify(wfCache[name]));
}

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal) out.push(iface.address);
    }
  }
  return out;
}

async function comfyFetch(pathname, opts = {}) {
  const r = await fetch(COMFY + pathname, opts);
  return r;
}

async function queuePrompt(workflow) {
  const r = await comfyFetch('/prompt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: workflow, client_id: 'outpaint-app' }),
  });
  const j = await r.json();
  if (!r.ok || j.error) {
    const msg = j.error?.message || JSON.stringify(j).slice(0, 500);
    const err = new Error(msg);
    err.details = j.node_errors || j.errors;
    throw err;
  }
  return j.prompt_id;
}

async function waitForDone(promptId, timeoutMs = 15 * 60 * 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await comfyFetch('/history/' + promptId);
    if (r.ok) {
      const h = await r.json();
      const entry = h[promptId];
      if (entry) {
        if (entry.status && entry.status.status_str === 'error') {
          const msgs = (entry.status.messages || [])
            .filter((m) => m[0] === 'execution_error')
            .map((m) => m[1] && (m[1].exception_message || m[1].node_type) || 'eroare');
          throw new Error(msgs.join('; '));
        }
        return entry.outputs || {};
      }
    }
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error('Timeout: generarea a durat prea mult');
}

function collectImages(outputs) {
  const images = [];
  for (const node of Object.values(outputs || {})) {
    for (const img of node.images || []) {
      images.push({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' });
    }
  }
  return images;
}

async function findOutput(outputs, prefix) {
  const slash = prefix.lastIndexOf('/');
  const sub = slash >= 0 ? prefix.slice(0, slash) : '';
  const base = slash >= 0 ? prefix.slice(slash + 1) : prefix;
  for (const [nodeId, node] of Object.entries(outputs || {})) {
    for (const img of node.images || []) {
      const imgSub = img.subfolder || '';
      if (imgSub === sub && (img.filename || '').startsWith(base)) {
        return { filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' };
      }
    }
  }
  return null;
}

app.get('/api/health', async (req, res) => {
  try {
    const r = await comfyFetch('/system_stats', { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    res.json({ comfy: 'ok', version: j.system && j.system.comfyui_version });
  } catch (e) {
    res.status(502).json({ comfy: 'offline', error: e.message });
  }
});

app.post('/api/upload', upload.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Niciun fisier primit.' });
    const form = new FormData();
    form.append('image', new Blob([req.file.buffer]), req.file.originalname || 'image.png');
    form.append('type', 'input');
    form.append('overwrite', 'true');
    const r = await comfyFetch('/upload/image', { method: 'POST', body: form });
    if (!r.ok) return res.status(502).json({ error: 'ComfyUI upload failed: ' + r.status });
    const j = await r.json();
    res.json({ name: j.name, subfolder: j.subfolder || '' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/rmbg', async (req, res) => {
  try {
    const { image, cacheKey } = req.body || {};
    if (!image) return res.status(400).json({ error: 'Lipseste imaginea.' });

    // cache per cheie (comanda + hash poza + geometrie): nu refacem extragerea degeaba
    const cache = readRmbgCache();
    if (cacheKey && cache[cacheKey]) {
      return res.json({ images: cache[cacheKey], cached: true });
    }

    const tag = 'rmbg_' + Date.now();
    const rmbgWf = loadWorkflow('workflow_rmbg.json');
    rmbgWf['10'].inputs.image = image;
    rmbgWf['170'].inputs.filename_prefix = tag + '/bg';
    rmbgWf['171'].inputs.filename_prefix = tag + '/fg';
    const rmbgId = await queuePrompt(rmbgWf);
    const rmbgOut = await waitForDone(rmbgId);

    const bg = await findOutput(rmbgOut, tag + '/bg');
    const fg = await findOutput(rmbgOut, tag + '/fg');
    if (!bg || !fg) throw new Error('RMBG: nu s-au gasit outputurile (bg/fg).');

    if (cacheKey) {
      const c = readRmbgCache();
      c[cacheKey] = { background: bg, foreground: fg };
      writeRmbgCache(c);
    }
    res.json({ images: { background: bg, foreground: fg } });
  } catch (e) {
    res.status(500).json({ error: e.message, details: e.details });
  }
});

async function uploadToInput(img) {
  const url = `${COMFY}/view?filename=${encodeURIComponent(img.filename)}&subfolder=${encodeURIComponent(img.subfolder)}&type=${encodeURIComponent(img.type)}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error('Nu am putut citi imaginea: ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  const form = new FormData();
  form.append('image', new Blob([buf], { type: 'image/png' }), 'pipe_bg_' + Date.now() + '.png');
  form.append('type', 'input');
  form.append('overwrite', 'true');
  const up = await comfyFetch('/upload/image', { method: 'POST', body: form });
  if (!up.ok) throw new Error('Upload fundal esuat: ' + up.status);
  const j = await up.json();
  return (j.subfolder ? j.subfolder + '/' : '') + j.name;
}

app.post('/api/generate', async (req, res) => {
  try {
    const {
      image,
      background,
      mask,
      prompt = 'extend image',
      left = 0,
      top = 0,
      right = 0,
      bottom = 0,
      feathering = 24,
      seed,
      steps = 20,
      guidance = 30,
    } = req.body || {};

    if (!image && !background) return res.status(400).json({ error: 'Lipseste imaginea.' });

    const tag = 'pipe_' + Date.now();
    let bgInputName = image;
    if (background) {
      bgInputName = await uploadToInput(background);
    }

    const outWf = loadWorkflow('workflow_outpaint.json');
    outWf['17'].inputs.image = bgInputName;
    // mask personalizat (ex. gaura de completat de pe pagina crop): alb = de pictat
    if (mask) {
      outWf['50'] = { class_type: 'LoadImage', inputs: { image: String(mask) } };
      outWf['38'].inputs.mask = ['50', 1];
    }
    outWf['23'].inputs.text = String(prompt);
    outWf['44'].inputs.left = Number(left) || 0;
    outWf['44'].inputs.top = Number(top) || 0;
    outWf['44'].inputs.right = Number(right) || 0;
    outWf['44'].inputs.bottom = Number(bottom) || 0;
    outWf['44'].inputs.feathering = Number(feathering) || 0;
    const useSeed = Number.isFinite(seed) && seed !== '' && seed !== null ? Math.floor(seed) : Math.floor(Math.random() * 2 ** 48);
    outWf['3'].inputs.seed = useSeed;
    outWf['3'].inputs.steps = Number(steps) || 20;
    outWf['26'].inputs.guidance = Number(guidance) || 30;
    outWf['9'].inputs.filename_prefix = tag + '/out';
    const outId = await queuePrompt(outWf);
    const outDone = await waitForDone(outId);

    const ext = await findOutput(outDone, tag + '/out');
    if (!ext) throw new Error('Outpaint: nu s-a gasit outputul.');

    res.json({ stage: 'done', seed: useSeed, images: { extended: ext } });
  } catch (e) {
    res.status(500).json({ error: e.message, details: e.details });
  }
});

app.post('/api/edit', async (req, res) => {
  try {
    const { image, prompt = '' } = req.body || {};
    if (!image) return res.status(400).json({ error: 'Lipseste imaginea.' });

    const tag = 'idedit_' + Date.now();
    const wf = loadWorkflow('image_ideogram_4_6_image_edit.json');
    wf['55'].inputs.image = image;
    if (String(prompt).trim()) wf['5'].inputs.value = String(prompt);
    wf['11'].inputs.noise_seed = Math.floor(Math.random() * 2 ** 48);
    wf['18'].inputs.filename_prefix = tag + '/edit';
    const id = await queuePrompt(wf);
    const done = await waitForDone(id);

    const edited = await findOutput(done, tag + '/edit');
    if (!edited) throw new Error('Ideogram edit: nu s-a gasit outputul.');

    res.json({ images: { edited } });
  } catch (e) {
    res.status(500).json({ error: e.message, details: e.details });
  }
});

function readHistoryIndex() {
  try { return JSON.parse(fs.readFileSync(HISTORY_INDEX, 'utf8')); } catch { return []; }
}

const RMBG_CACHE = path.join(__dirname, 'rmbg-cache.json');
function readRmbgCache() {
  try { return JSON.parse(fs.readFileSync(RMBG_CACHE, 'utf8')); } catch { return {}; }
}
function writeRmbgCache(obj) {
  fs.writeFileSync(RMBG_CACHE, JSON.stringify(obj, null, 2));
}

function writeHistoryIndex(list) {
  fs.writeFileSync(HISTORY_INDEX, JSON.stringify(list, null, 2));
}

app.post('/api/history', upload.single('image'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Niciun fisier primit.' });
    const label = String(req.body.label || '').slice(0, 40);
    const kind = String(req.body.kind || 'outpaint').slice(0, 20);
    const seed = req.body.seed != null && req.body.seed !== '' ? String(req.body.seed).slice(0, 40) : null;
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '_' +
                  pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()) + '_' +
                  Math.random().toString(36).slice(2, 6);
    const file = stamp + '.png';
    fs.writeFileSync(path.join(HISTORY_DIR, file), req.file.buffer);
    const list = readHistoryIndex();
    list.push({ file, savedAt: now.toISOString(), label, kind, seed });
    writeHistoryIndex(list);
    res.json({ ok: true, file });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/history', (req, res) => {
  res.json({ items: readHistoryIndex().slice().reverse() });
});

app.get('/api/history/image', (req, res) => {
  const file = path.basename(String(req.query.file || ''));
  const full = path.join(HISTORY_DIR, file);
  if (!file || !fs.existsSync(full)) return res.status(404).send('inexistent');
  res.setHeader('Cache-Control', 'no-store');
  if (req.query.download) {
    const label = String(req.query.label || '').replace(/[^\w.-]+/g, '_');
    res.setHeader('Content-Disposition', 'attachment; filename="istoric_' + (label || file) + '.png"');
  }
  res.sendFile(full);
});

app.get('/api/image', async (req, res) => {
  try {
    const { filename, subfolder = '', type = 'output' } = req.query;
    if (!filename) return res.status(400).send('lipseste filename');
    const url = `${COMFY}/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(subfolder)}&type=${encodeURIComponent(type)}`;
    const r = await fetch(url);
    if (!r.ok) return res.status(r.status).send('imagine indisponibila');
    res.setHeader('Content-Type', r.headers.get('content-type') || 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.status(500).send(e.message);
  }
});

app.get('/crop', (req, res) => res.sendFile(path.join(__dirname, 'public', 'crop.html')));

// Finalul aplicat pe comanda, salvat pe disc per ID: /api/final/<id>
const FINAL_DIR = path.join(__dirname, 'finals');
fs.mkdirSync(FINAL_DIR, { recursive: true });
app.post('/api/final', upload.single('image'), (req, res) => {
  try {
    const id = String(req.body.id || '').replace(/[^\w.-]/g, '').slice(0, 40);
    if (!req.file || !id) return res.status(400).json({ error: 'id/fisier lipsa' });
    fs.writeFileSync(path.join(FINAL_DIR, id + '.png'), req.file.buffer);
    // copia "last": pagina crop il gaseste si cand vine fara parametri in URL
    fs.writeFileSync(path.join(FINAL_DIR, 'last.png'), req.file.buffer);
    res.json({ ok: true, id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get('/api/final/:id', (req, res) => {
  const id = String(req.params.id).replace(/[^\w.-]/g, '');
  const f = path.join(FINAL_DIR, id + '.png');
  if (!id || !fs.existsSync(f)) return res.status(404).send('inexistent');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(f);
});
// Comenzi prin ID: /788738 etc. (deocamdata sursele sunt hardcodate in crop.html)
app.use((req, res, next) => {
  if (/^\/\d+$/.test(req.path)) return res.sendFile(path.join(__dirname, 'public', 'crop.html'));
  next();
});

// Proxy pentru fisiere de pe darurialese.com (SVG gravuri + poze client),
// pentru ca browserul nu are CORS/hotlink liber; serverul trimmed fetch-ui fara Referer.
const PROXY_HOSTS = ['darurialese.com', 'www.darurialese.com', 'localhost', '127.0.0.1'];
app.get('/api/proxy', async (req, res) => {
  try {
    const u = new URL(String(req.query.url || ''));
    if (!['http:', 'https:'].includes(u.protocol) || !PROXY_HOSTS.includes(u.hostname)) {
      return res.status(403).send('host nepermis');
    }
    const r = await fetch(u.href, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) return res.status(r.status).send('upstream ' + r.status);
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.status(500).send(e.message);
  }
});

const server = app.listen(PORT, '0.0.0.0', () => {
  const ips = lanAddresses();
  console.log('');
  console.log('  Flux Outpaint App');
  console.log(`  Local:    http://localhost:${PORT}`);
  for (const ip of ips) console.log(`  In retea: http://${ip}:${PORT}`);
  console.log(`  ComfyUI:  ${COMFY}`);
  console.log('');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Portul ${PORT} e deja folosit.`);
    process.exit(1);
  }
  throw err;
});