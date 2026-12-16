/**
 * Beatmaker desktop: the web app in a window of its own, plus what a browser can't do.
 *
 * - Drop songs on Beatmaker.exe (or run `Beatmaker.exe song.mp3 …`): each is remade and everything
 *   is exported into a folder next to it, with no clicks.
 * - Every download the app makes (instrument recordings, the separation, transcription and speech
 *   models, libraries) goes through a disk cache with retries: a flaky connection can't swap a
 *   recording for a synth stand-in, and after the first time it all works offline.
 * - The page is cross-origin isolated, so the models can use every CPU core.
 */
const { app, BrowserWindow, protocol, net, ipcMain, dialog, shell, Menu, powerSaveBlocker, safeStorage } = require('electron');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const fsp = fs.promises;
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');

const APP_DIR = path.join(__dirname, 'app');
const AUDIO = /\.(mp3|wav|m4a|aac|flac|ogg|oga|opus|wma|aif|aiff|webm|mp4|m4v|mov)$/i;
/** Hosts the app downloads from: cached on disk, retried, and allowed into the isolated page. */
const CACHED_HOSTS = new Set(['cdn.jsdelivr.net', 'gleitz.github.io', 'tambien.github.io', 'huggingface.co', 'fonts.googleapis.com', 'fonts.gstatic.com']);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
};

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// The video is recorded in real time: keep drawing and playing when the window is covered,
// minimized or in the background (Windows otherwise stops painting a hidden window).
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
]);

// ---------------------------------------------------------------------------------------------
// Log (in the app's data folder: beatmaker.log)

let logFile = null;
function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}\n`;
  try {
    logFile ??= path.join(app.getPath('userData'), 'beatmaker.log');
    fs.appendFileSync(logFile, line);
  } catch {
    // No log is no reason to stop.
  }
}

// ---------------------------------------------------------------------------------------------
// Command line: songs to remake and options

function parseArgs(argv) {
  const songs = [];
  // Instrumental by default: no lyrics, no vocals.
  const options = { thorough: false, lyrics: false, vocals: false, video: true, stems: false, quick: false, tidy: true, hidden: false, vst: true, originalStems: [] };
  let out = null;
  let quit = false;
  let pick = null;
  let plugin = null;
  let noWindow = false;
  let kits = null;
  let ymt3 = null;
  let sep = null;
  let fitPlugin = null;
  let fitPreset = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all-instruments') options.thorough = true;
    else if (a === '--lyrics') options.lyrics = true;
    else if (a === '--vocals') options.vocals = true;
    else if (a === '--no-tidy') options.tidy = false;
    else if (a === '--original-stems') options.originalStems = ['drums', 'bass', 'other']; // not a remake: plays the original's separated parts
    else if (a.startsWith('--original-stems=')) options.originalStems = a.slice(17).split(',').filter((x) => ['drums', 'bass', 'other'].includes(x));
    else if (a === '--hidden') options.hidden = true; // no window shown: for jobs left running in the background
    else if (a === '--no-vst') options.vst = false;
    else if (a === '--quick') options.quick = true; // analysis and report only, no exports
    else if (a === '--no-video') options.video = false;
    else if (a === '--stems') options.stems = true;
    else if (a === '--quit') quit = true;
    else if (a === '--pick-sound') pick = argv[++i] ?? null;
    else if (a === '--plugin') plugin = argv[++i] ?? null;
    else if (a === '--no-window') noWindow = true;
    else if (a === '--kits') kits = argv[++i] ?? null;
    else if (a === '--ymt3') ymt3 = argv[++i] ?? null;
    else if (a === '--sep') sep = argv[++i] ?? null;
    else if (a === '--fit-plugin') fitPlugin = argv[++i] ?? null; // with --fit-preset: the plugin sound the chords are played with
    else if (a === '--fit-preset') fitPreset = argv[++i] ?? null;
    else if (a === '--out') out = argv[++i] ?? null;
    else if (a.startsWith('--out=')) out = a.slice(6);
    else if (!a.startsWith('-') && AUDIO.test(a) && fs.existsSync(a)) songs.push(path.resolve(a));
  }
  return { songs, options, out, quit, pick: pick && { roles: pick.split(',').filter(Boolean), plugin, noWindow }, kits, ymt3, sep, fitPlugin, fitPreset };
}

// The first entries are the program (and the app folder when run as `electron .`).
const cli = parseArgs(process.argv.slice(app.isPackaged ? 1 : 2));

/** Where a song's results go: a folder next to it, or under Documents if that isn't writable. */
async function outDirFor(song, root = cli.out) {
  const name = `${path.parse(song).name} - Beatmaker`.replace(/[<>:"/\\|?*]/g, '_');
  const tries = [root ? path.join(path.resolve(root), name) : path.join(path.dirname(song), name), path.join(app.getPath('documents'), 'Beatmaker', name)];
  for (const dir of tries) {
    try {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.access(dir, fs.constants.W_OK);
      return dir;
    } catch {
      // Try the next place.
    }
  }
  return tries[tries.length - 1];
}

// ---------------------------------------------------------------------------------------------
// Jobs: one song at a time

let win = null;
let rendererReady = false;
let busy = null;
let nextId = 1;
const queue = [];
const finished = [];

async function enqueue(songs, options = cli.options) {
  for (const song of songs) queue.push({ id: nextId++, path: song, name: path.basename(song), outDir: await outDirFor(song), options });
  log('queued', songs.length, 'song(s)');
  pump();
}

function pump() {
  if (!rendererReady || busy || !win) return;
  const job = queue.shift();
  if (!job) {
    if (!finished.length) return;
    const last = finished[finished.length - 1];
    if (cli.quit) app.quit();
    else if (last.ok && !cli.options.quick) void shell.openPath(last.outDir);
    finished.length = 0;
    return;
  }
  busy = job;
  // A song takes a while: don't let the computer sleep in the middle of it.
  job.blocker = powerSaveBlocker.start('prevent-app-suspension');
  log('start', job.path, '->', job.outDir);
  win.webContents.send('job', { id: job.id, path: job.path, name: job.name, outDir: job.outDir, options: job.options });
}

ipcMain.on('renderer-ready', () => {
  rendererReady = true;
  pump();
});

ipcMain.on('job-done', async (_e, id, result) => {
  const job = busy && busy.id === id ? busy : null;
  busy = null;
  win?.setProgressBar(-1);
  win?.setTitle('Beatmaker');
  if (job) {
    if (powerSaveBlocker.isStarted(job.blocker)) powerSaveBlocker.stop(job.blocker);
    log('done', job.path, result.ok ? `ok, ${result.files.length} files` : `failed: ${result.error}`);
    if (!result.ok) await fsp.writeFile(path.join(job.outDir, 'error.txt'), `Beatmaker couldn't finish ${job.name}:\n${result.error}\n`).catch(() => {});
    finished.push({ ...job, ok: result.ok });
  }
  pump();
});

// ---------------------------------------------------------------------------------------------
// Files

const safeFileName = (n) => String(n).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 180) || 'file';

ipcMain.handle('read-file', (_e, p) => fsp.readFile(p));
ipcMain.handle('write-file', async (_e, dir, name, data) => {
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, safeFileName(name));
  await fsp.writeFile(file, Buffer.from(data));
  return file;
});
ipcMain.handle('save-as', async (_e, name, data) => {
  const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('downloads'), safeFileName(name)) });
  if (r.canceled || !r.filePath) return false;
  await fsp.writeFile(r.filePath, Buffer.from(data));
  return true;
});
ipcMain.handle('open-folder', (_e, dir) => shell.openPath(dir));
ipcMain.handle('out-dir-for', (_e, song) => outDirFor(song, null));
ipcMain.handle('choose-songs', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Songs to remake',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Audio', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'wma', 'aiff', 'webm', 'mp4'] }],
  });
  if (r.canceled) return 0;
  await enqueue(r.filePaths);
  return r.filePaths.length;
});
ipcMain.on('version', (e) => (e.returnValue = app.getVersion()));

// ---------------------------------------------------------------------------------------------
// Your drum samples: `--kits <folder>` (remembered) is searched for the best kick, snare and hats

const kitsFile = () => path.join(app.getPath('userData'), 'kits.txt');
const AUDIO_HIT = /.(wav|aif|aiff|flac)$/i;
/** Longest file taken for a drum hit (about 3 s of stereo 24-bit): bigger ones are loops. */
const MAX_HIT_BYTES = 1.2e6;

ipcMain.handle('kit-files', async () => {
  let root = null;
  try {
    root = (await fsp.readFile(kitsFile(), 'utf8')).trim();
  } catch {
    return [];
  }
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > 8 || out.length > 20000) return;
    let items = [];
    try {
      items = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const p = path.join(dir, it.name);
      if (it.isDirectory()) await walk(p, depth + 1);
      else if (AUDIO_HIT.test(it.name)) {
        const st = await fsp.stat(p).catch(() => null);
        if (st && st.size > 1000 && st.size <= MAX_HIT_BYTES) out.push({ path: p, rel: path.relative(root, p).split(path.sep).join('/') });
      }
    }
  };
  await walk(root, 0);
  return out;
});

// ---------------------------------------------------------------------------------------------
// Your VST instruments: notes played through a sound you picked once (see vst/host.py)

const vstDir = () => path.join(app.getPath('userData'), 'vst');
const vstScript = () => path.join(app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked') : __dirname, 'vst', 'host.py');

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: !opts.show, ...opts.spawn });
    } catch (e) {
      resolve({ code: -1, out: String(e) });
      return;
    }
    const take = (d) => {
      out += d;
      if (opts.onLine) for (const l of String(d).split(/\r?\n/)) if (l.trim()) opts.onLine(l);
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    child.on('error', (e) => resolve({ code: -1, out: String(e) }));
    child.on('close', (code) => resolve({ code, out }));
  });
}

let python = null;
/** A Python that can run the host: the one in BEATMAKER_PYTHON, else `py -3` or `python`, installing pedalboard if it's missing. */
async function findPython() {
  if (python) return python;
  const candidates = [process.env.BEATMAKER_PYTHON && [process.env.BEATMAKER_PYTHON], ['py', '-3'], ['python']].filter(Boolean);
  const has = (c) => run(c[0], [...c.slice(1), '-c', 'import pedalboard, numpy']);
  let runs = null;
  for (const c of candidates) {
    if ((await has(c)).code === 0) return (python = c);
    if (!runs && (await run(c[0], [...c.slice(1), '-c', 'pass'])).code === 0) runs = c;
  }
  if (runs) {
    log('installing pedalboard for', runs.join(' '));
    await run(runs[0], [...runs.slice(1), '-m', 'pip', 'install', '--user', '--quiet', 'pedalboard', 'numpy']);
    if ((await has(runs)).code === 0) return (python = runs);
  }
  return null;
}

/** The sounds picked so far: { melody: { name, plugin }, drums: … } (only those whose files are still there). */
async function vstSounds() {
  try {
    const cfg = JSON.parse(await fsp.readFile(path.join(vstDir(), 'sounds.json'), 'utf8'));
    const out = {};
    for (const [role, s] of Object.entries(cfg)) if (fs.existsSync(path.join(vstDir(), s.dir, 'sound.json'))) out[role] = { name: s.name, plugin: s.plugin };
    return out;
  } catch {
    return {};
  }
}
ipcMain.handle('vst-sounds', () => (cli.options.vst === false ? {} : vstSounds()));

/** job = { duration, parts: [{ role, notes: [{ p, s, e, v }], channel?, shift? }] } → { role: WAV bytes } (or { error }). */
ipcMain.handle('vst-render', async (_e, job) => {
  const sounds = await vstSounds();
  const py = await findPython();
  if (!py) return { error: "Python with pedalboard isn't available (set BEATMAKER_PYTHON, or install Python)" };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-vst-'));
  try {
    const parts = job.parts.filter((p) => sounds[p.sound ?? p.role]).map((p) => ({ ...p, soundDir: path.join(vstDir(), p.sound ?? p.role) }));
    await fsp.writeFile(path.join(tmp, 'job.json'), JSON.stringify({ duration: job.duration, outDir: tmp, parts }));
    const r = await run(py[0], [...py.slice(1), vstScript(), 'render', path.join(tmp, 'job.json')], { onLine: (l) => log('vst', l.slice(0, 300)) });
    if (r.code !== 0) return { error: `The VST host failed: ${r.out.trim().split('\n').slice(-3).join(' ').slice(0, 300)}` };
    const files = {};
    for (const p of parts) files[p.role] = await fsp.readFile(path.join(tmp, `${p.role}.wav`));
    return { files };
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------------------------
// YourMT3+ (`--ymt3 <folder>`, remembered): a second transcription that labels notes by instrument

const ymt3File = () => path.join(app.getPath('userData'), 'ymt3.txt');
function ymt3Root() {
  try {
    const root = fs.readFileSync(ymt3File(), 'utf8').trim();
    return fs.existsSync(path.join(root, 'venv', 'Scripts', 'python.exe')) && fs.existsSync(path.join(root, 'code')) ? root : null;
  } catch {
    return null;
  }
}
ipcMain.handle('ymt3-ready', () => !!ymt3Root());
/** wav bytes (the stem) → { notes: [{ p, s, e, v, prog }] } (seconds from the start of the wav), or { error }. */
ipcMain.handle('ymt3-run', async (_e, wav, seconds) => {
  const root = ymt3Root();
  if (!root) return { error: 'YourMT3+ is not set up (start Beatmaker once with --ymt3 <folder>)' };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-ymt3-'));
  try {
    const input = path.join(tmp, 'in.wav');
    const out = path.join(tmp, 'out.json');
    await fsp.writeFile(input, Buffer.from(wav));
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', TEMP: tmp, TMP: tmp };
    const r = await run(path.join(root, 'venv', 'Scripts', 'python.exe'), [path.join(path.dirname(vstScript()), 'ymt3.py'), root, input, '0', String(seconds), '2', out], {
      spawn: { env },
      onLine: (l) => /^(segments|batch|notes)/.test(l) && log('ymt3', l.slice(0, 160)),
    });
    if (r.code !== 0 || !fs.existsSync(out)) return { error: `YourMT3+ failed: ${r.out.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 240)}` };
    return { notes: JSON.parse(await fsp.readFile(out, 'utf8')) };
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// Taking the voice out first (`--sep <folder>`, remembered): BS-Roformer (vst/devocal.py) in the folder's own
// Python. The result is cached per song (userData/devocal), as it takes a couple of minutes.

const sepFile = () => path.join(app.getPath('userData'), 'sep.txt');
function sepRoot() {
  try {
    const root = fs.readFileSync(sepFile(), 'utf8').trim();
    return fs.existsSync(path.join(root, 'venv', 'Scripts', 'python.exe')) && fs.existsSync(path.join(root, 'models')) ? root : null;
  } catch {
    return null;
  }
}
ipcMain.handle('devocal-ready', () => !!sepRoot());
/** wav bytes (the whole song) → { instrumental, vocals } as WAV bytes, or { error }. */
ipcMain.handle('devocal-run', async (_e, wav) => {
  const root = sepRoot();
  if (!root) return { error: 'Voice removal is not set up (start Beatmaker once with --sep <folder>)' };
  try {
    const bytes = Buffer.from(wav);
    const dir = path.join(app.getPath('userData'), 'devocal', crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 16));
    const inst = path.join(dir, 'instrumental.wav');
    const voc = path.join(dir, 'vocals.wav');
    if (!(fs.existsSync(inst) && fs.existsSync(voc))) {
      await fsp.mkdir(dir, { recursive: true });
      const input = path.join(dir, 'in.wav');
      await fsp.writeFile(input, bytes);
      const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
      const r = await run(path.join(root, 'venv', 'Scripts', 'python.exe'), [path.join(path.dirname(vstScript()), 'devocal.py'), root, input, dir], {
        spawn: { env },
        onLine: (l) => /^(RESULT|Traceback|\w*Error)/.test(l) && log('devocal', l.slice(0, 200)),
      });
      void fsp.rm(input, { force: true }).catch(() => {});
      if (r.code !== 0 || !fs.existsSync(inst) || !fs.existsSync(voc)) return { error: `Voice removal failed: ${r.out.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 240)}` };
    }
    return { instrumental: await fsp.readFile(inst), vocals: await fsp.readFile(voc) };
  } catch (e) {
    return { error: String(e && e.message) };
  }
});

// Cleaning the bleed of a voice out of a separated stem (vst/declean.py, in the --sep folder's Python).
/** stem and vocals as WAV bytes, the song's tempo and where it starts in the audio â†’ the cleaned stem as WAV bytes, or { error }. */
ipcMain.handle('stem-clean', async (_e, stem, vocals, bpm, offset) => {
  const root = sepRoot();
  if (!root) return { error: 'Voice removal is not set up (start Beatmaker once with --sep <folder>)' };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-clean-'));
  try {
    const a = path.join(tmp, 'stem.wav');
    const b = path.join(tmp, 'vocals.wav');
    const out = path.join(tmp, 'out.wav');
    await fsp.writeFile(a, Buffer.from(stem));
    await fsp.writeFile(b, Buffer.from(vocals));
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    const r = await run(path.join(root, 'venv', 'Scripts', 'python.exe'), [path.join(path.dirname(vstScript()), 'declean.py'), a, b, out, String(bpm), String(offset)], {
      spawn: { env },
      onLine: (l) => /^(loops|RESULT|Traceback|\w*Error)/.test(l) && log('declean', l.slice(0, 200)),
    });
    if (r.code !== 0 || !fs.existsSync(out)) return { error: `Cleaning failed: ${r.out.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 240)}` };
    return { wav: await fsp.readFile(out) };
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// Beats and downbeats (vst/beats.py: Beat This!, in the --sep folder's Python).
ipcMain.handle('beats-ready', () => !!sepRoot());
/** wav bytes → { beats, downbeats } in seconds, or { error }. */
ipcMain.handle('beats-run', async (_e, wav) => {
  const root = sepRoot();
  if (!root) return { error: 'Beat tracking is not set up (start Beatmaker once with --sep <folder>)' };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-beats-'));
  try {
    const input = path.join(tmp, 'in.wav');
    const out = path.join(tmp, 'out.json');
    await fsp.writeFile(input, Buffer.from(wav));
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    const r = await run(path.join(root, 'venv', 'Scripts', 'python.exe'), [path.join(path.dirname(vstScript()), 'beats.py'), input, out], { spawn: { env } });
    if (r.code !== 0 || !fs.existsSync(out)) return { error: 'Beat tracking failed: ' + r.out.trim().slice(-200) };
    return JSON.parse(await fsp.readFile(out, 'utf8'));
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// Drum recordings shaped to the hits of a drum stem (vst/drumshape.py, in the --sep folder's Python).
/** wav bytes and [{ key, name, times, sample bytes }] → { parts: [{ key, wav bytes }] }, or { error }. */
ipcMain.handle('drumshape-run', async (_e, wav, parts) => {
  const root = sepRoot();
  if (!root) return { error: 'Not set up (start Beatmaker once with --sep <folder>)' };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-drumshape-'));
  try {
    const input = path.join(tmp, 'in.wav');
    const out = path.join(tmp, 'out.json');
    await fsp.writeFile(input, Buffer.from(wav));
    const job = [];
    for (const [i, p] of parts.entries()) {
      // (only the extension of the name is kept: it tells the decoder what the file is)
      const file = path.join(tmp, 'sample' + i + (/\.(wav|mp3|flac|ogg|aif|aiff|m4a)$/i.exec(String(p.name)) || ['.wav'])[0].toLowerCase());
      await fsp.writeFile(file, Buffer.from(p.sample));
      job.push({ key: String(p.key), times: p.times, sample: file });
    }
    await fsp.writeFile(path.join(tmp, 'job.json'), JSON.stringify(job));
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    const r = await run(path.join(root, 'venv', 'Scripts', 'python.exe'), [path.join(path.dirname(vstScript()), 'drumshape.py'), input, path.join(tmp, 'job.json'), out], { spawn: { env } });
    if (r.code !== 0 || !fs.existsSync(out)) return { error: 'It failed: ' + r.out.trim().slice(-200) };
    const done = JSON.parse(await fsp.readFile(out, 'utf8'));
    return { parts: await Promise.all(done.map(async (d) => ({ key: d.key, wav: new Uint8Array(await fsp.readFile(d.wav)) }))) };
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// A melodic part read as notes on sounds fitted to it (vst/resynth.py, in the --sep folder's Python).
/** wav bytes → { step, harmonics, kinds, notes } (see resynth.py), or { error }. */
ipcMain.handle('resynth-run', async (_e, wav, grid) => {
  const root = sepRoot();
  if (!root) return { error: 'Not set up (start Beatmaker once with --sep <folder>)' };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-resynth-'));
  try {
    const input = path.join(tmp, 'in.wav');
    const out = path.join(tmp, 'out.json');
    const gridFile = path.join(tmp, 'grid.json');
    await fsp.writeFile(input, Buffer.from(wav));
    await fsp.writeFile(gridFile, JSON.stringify(grid));
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    const r = await run(path.join(root, 'venv', 'Scripts', 'python.exe'), [path.join(path.dirname(vstScript()), 'resynth.py'), input, out, gridFile], { spawn: { env } });
    if (r.code !== 0 || !fs.existsSync(out)) return { error: 'It failed: ' + r.out.trim().slice(-200) };
    return JSON.parse(await fsp.readFile(out, 'utf8'));
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// A plugin preset for the chords (vst/vstfit.py): `--fit-plugin <plugin.vst3> --fit-preset <preset>`, remembered
// (`--fit-preset none` forgets it). The notes read from the original, each with its own level curve, are played
// with that preset.
const fitSoundFile = () => path.join(app.getPath('userData'), 'fit-sound.json');
function fitSound() {
  try {
    const s = JSON.parse(fs.readFileSync(fitSoundFile(), 'utf8'));
    return sepRoot() && fs.existsSync(s.plugin) && fs.existsSync(s.preset) ? s : null;
  } catch {
    return null;
  }
}
ipcMain.handle('fitsound-get', () => {
  const s = fitSound();
  return s ? { name: path.parse(s.preset).name, plugin: path.parse(s.plugin).name } : null;
});
/** { step, notes } (resynth's, times in seconds from the start of the render) → { wav } or { error }. */
ipcMain.handle('fitsound-render', async (_e, notes) => {
  const s = fitSound();
  if (!s) return { error: 'No plugin sound is set' };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-fitsound-'));
  try {
    const input = path.join(tmp, 'notes.json');
    const out = path.join(tmp, 'out.wav');
    await fsp.writeFile(input, JSON.stringify(notes));
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    const r = await run(path.join(sepRoot(), 'venv', 'Scripts', 'python.exe'), [path.join(path.dirname(vstScript()), 'vstfit.py'), s.plugin, s.preset, input, out], { spawn: { env } });
    if (r.code !== 0 || !fs.existsSync(out)) return { error: 'It failed: ' + r.out.trim().slice(-200) };
    return { wav: new Uint8Array(await fsp.readFile(out)) };
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// Send a song's four parts to a Stem2 speaker: package them (vst/stem2_pack.py), and if the speaker is plugged in
// as a USB drive, copy the new track onto it. Only ever adds one new folder; nothing on the device is replaced.
function stem2Drive() {
  for (const c of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
    const r = c + ':\\';
    try {
      if (fs.existsSync(r + '_tra_local\\.firmware') && fs.existsSync(r + '.track.inf') && fs.existsSync(r + '_track')) return r;
    } catch {
      /* drive not ready */
    }
  }
  return null;
}
ipcMain.handle('stem2-send', async (_e, job) => {
  const py = await findPython();
  if (!py) return { error: 'Python was not found' };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-stem2-'));
  try {
    const stems = {};
    for (const [name, bytes] of Object.entries(job.stems)) {
      stems[name] = path.join(tmp, name + '.wav');
      await fsp.writeFile(stems[name], Buffer.from(bytes));
    }
    const out = path.join(app.getPath('userData'), 'stem2-packages');
    await fsp.mkdir(out, { recursive: true });
    const jobFile = path.join(tmp, 'job.json');
    await fsp.writeFile(jobFile, JSON.stringify({ ...job, stems, out }));
    const r = await run(py[0], [...py.slice(1), path.join(path.dirname(vstScript()), 'stem2_pack.py'), jobFile], { spawn: { env: { ...process.env, PYTHONIOENCODING: 'utf-8' } } });
    const line = r.out.split(/\r?\n/).find((l) => l.startsWith('RESULT '));
    if (r.code !== 0 || !line) return { error: 'Packaging failed: ' + r.out.trim().slice(-240) };
    const info = JSON.parse(line.slice(7));
    const drive = stem2Drive();
    if (!drive) return { ...info, copied: false };
    const dest = path.join(drive, ...info.device_folder.split('/'));
    if (fs.existsSync(dest)) return { ...info, copied: false, error: 'That track id is already on the speaker' };
    const stage = path.join(path.dirname(dest), '.beatmaker-staging');
    await fsp.mkdir(stage, { recursive: true });
    const sha = async (f) => crypto.createHash('sha256').update(await fsp.readFile(f)).digest('hex');
    for (const f of ['meta.dat', 'combi.mp4']) {
      await fsp.copyFile(path.join(info.folder, f), path.join(stage, f));
      if ((await sha(path.join(stage, f))) !== (await sha(path.join(info.folder, f)))) {
        await fsp.rm(stage, { recursive: true, force: true });
        return { ...info, copied: false, error: 'The copy on the speaker did not match (' + f + ')' };
      }
    }
    await fsp.rename(stage, dest);
    log('stem2 copied', dest);
    return { ...info, copied: true, drive };
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// Vocal presets measured from a reference vocal (vst/vocal_reference.py), kept in userData/vocal-presets.
const presetDir = () => path.join(app.getPath('userData'), 'vocal-presets');
const presetFile = (name) => path.join(presetDir(), String(name).replace(/[^a-z0-9 _()-]/gi, '').trim().slice(0, 60) + '.json');
ipcMain.handle('vocal-presets', async () => {
  try {
    const out = [];
    for (const f of await fsp.readdir(presetDir())) if (f.endsWith('.json')) out.push(JSON.parse(await fsp.readFile(path.join(presetDir(), f), 'utf8')));
    return out;
  } catch {
    return [];
  }
});
ipcMain.handle('vocal-preset-make', async (_e, job) => {
  const root = sepRoot();
  if (!root) return { error: 'Not set up (start Beatmaker once with --sep <folder>)' };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-ref-'));
  try {
    const file = presetFile(job.name);
    if (path.basename(file) === '.json') return { error: 'Give the preset a name' };
    await fsp.mkdir(presetDir(), { recursive: true });
    const ref = path.join(tmp, 'ref.wav');
    await fsp.writeFile(ref, Buffer.from(job.reference));
    const args = [path.join(path.dirname(vstScript()), 'vocal_reference.py'), ref, file, path.basename(file, '.json'), '--source', String(job.source || '')];
    if (job.bpm) args.push('--bpm', String(job.bpm));
    const r = await run(path.join(root, 'venv', 'Scripts', 'python.exe'), args, { spawn: { env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } } });
    if (r.code !== 0 || !fs.existsSync(file)) return { error: 'It failed: ' + r.out.trim().slice(-240) };
    return { preset: JSON.parse(await fsp.readFile(file, 'utf8')) };
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// The vocal engineer (vst/vocal_engineer.py, in the --sep folder's Python): a vocal and its beat in, the report and
// the before / after / processed WAVs out.
ipcMain.handle('vocal-engineer', async (_e, job) => {
  const root = sepRoot();
  if (!root) return { error: 'The vocal engineer is not set up (start Beatmaker once with --sep <folder>)' };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-vox-'));
  try {
    const dir = ['clean', 'melodic', 'aggressive', 'distorted', 'airy'].includes(job.direction) ? job.direction : 'clean';
    await fsp.writeFile(path.join(tmp, 'vocal.wav'), Buffer.from(job.vocal));
    await fsp.writeFile(path.join(tmp, 'beat.wav'), Buffer.from(job.beat));
    const args = [path.join(path.dirname(vstScript()), 'vocal_engineer.py'), path.join(tmp, 'vocal.wav'), path.join(tmp, 'beat.wav'), path.join(tmp, 'out'), dir];
    if (job.retune) args.push('--retune');
    if (job.preset && fs.existsSync(presetFile(job.preset))) args.push('--preset', presetFile(job.preset));
    const r = await run(path.join(root, 'venv', 'Scripts', 'python.exe'), args, { spawn: { env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } } });
    const rep = path.join(tmp, 'out', 'analysis_' + dir + '.json');
    if (r.code !== 0 || !fs.existsSync(rep)) return { error: 'It failed: ' + r.out.trim().slice(-240) };
    const out = (f) => fsp.readFile(path.join(tmp, 'out', f));
    return { report: JSON.parse(await fsp.readFile(rep, 'utf8')), before: await out('mix_before.wav'), after: await out('mix_after_' + dir + '.wav'), processed: await out('vocal_processed_' + dir + '.wav') };
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

// Spotify: login in the user's own browser (Authorization Code with PKCE, no client secret), library and playlist
// reading, and playback control of the user's Spotify devices. Tokens stay here, encrypted on disk with the
// operating system's key store; the page only ever gets API results. Spotify audio is never fetched or captured.
const SPOTIFY_REDIRECT = 'http://127.0.0.1:8888/callback';
const SPOTIFY_SCOPES = 'playlist-read-private user-library-read user-read-playback-state user-modify-playback-state';
const spotifyIdFile = () => path.join(app.getPath('userData'), 'spotify-client.txt');
const spotifyTokenFile = () => path.join(app.getPath('userData'), 'spotify-token.bin');
const spotifyClientId = () => {
  try {
    return fs.readFileSync(spotifyIdFile(), 'utf8').trim();
  } catch {
    return '';
  }
};
function spotifyTokens() {
  try {
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(spotifyTokenFile())));
  } catch {
    return null;
  }
}
function spotifySave(t) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('This computer cannot encrypt the login, so it is not kept');
  fs.writeFileSync(spotifyTokenFile(), safeStorage.encryptString(JSON.stringify(t)));
}
async function spotifyToken(params) {
  const r = await net.fetch('https://accounts.spotify.com/api/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString(), bypassCustomProtocolHandlers: true });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(j.error_description || j.error || 'Spotify refused the login (' + r.status + ')');
  return j;
}
/** A valid access token, refreshed when it is about to run out. */
async function spotifyAccess() {
  const t = spotifyTokens();
  if (!t) return null;
  if (Date.now() < t.expires - 60000) return t.access;
  const j = await spotifyToken({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: spotifyClientId() });
  spotifySave({ access: j.access_token, refresh: j.refresh_token || t.refresh, expires: Date.now() + j.expires_in * 1000 });
  return j.access_token;
}
ipcMain.handle('spotify-status', () => ({ clientId: !!spotifyClientId(), loggedIn: !!spotifyTokens(), redirect: SPOTIFY_REDIRECT }));
ipcMain.handle('spotify-set-client', (_e, id) => {
  if (!/^[0-9a-f]{32}$/.test(String(id))) return { error: 'A Spotify Client ID is 32 letters and digits' };
  fs.writeFileSync(spotifyIdFile(), String(id));
  return {};
});
ipcMain.handle('spotify-logout', () => {
  try {
    fs.unlinkSync(spotifyTokenFile());
  } catch {
    /* was not logged in */
  }
  return {};
});
ipcMain.handle('spotify-login', async () => {
  const clientId = spotifyClientId();
  if (!clientId) return { error: 'No Client ID set' };
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex');
  try {
    const code = await new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, SPOTIFY_REDIRECT);
        if (u.pathname !== '/callback') return void res.writeHead(404).end();
        const ok = u.searchParams.get('state') === state && u.searchParams.get('code');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(ok ? '<p>Connected. You can close this tab and go back to Beatmaker.</p>' : '<p>The login did not complete. You can close this tab.</p>');
        server.close();
        clearTimeout(timer);
        if (ok) resolve(u.searchParams.get('code'));
        else reject(new Error(u.searchParams.get('error') === 'access_denied' ? 'You declined the login' : 'The login came back wrong (state mismatch or no code)'));
      });
      const timer = setTimeout(() => (server.close(), reject(new Error('No login within 3 minutes'))), 180000);
      server.on('error', (e) => (clearTimeout(timer), reject(new Error('Could not listen on 127.0.0.1:8888 (' + e.code + ')'))));
      server.listen(8888, '127.0.0.1', () => {
        const q = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: SPOTIFY_REDIRECT, state, scope: SPOTIFY_SCOPES, code_challenge_method: 'S256', code_challenge: challenge });
        void shell.openExternal('https://accounts.spotify.com/authorize?' + q);
      });
    });
    const j = await spotifyToken({ grant_type: 'authorization_code', code, redirect_uri: SPOTIFY_REDIRECT, client_id: clientId, code_verifier: verifier });
    spotifySave({ access: j.access_token, refresh: j.refresh_token, expires: Date.now() + j.expires_in * 1000 });
    return {};
  } catch (e) {
    return { error: String(e && e.message) };
  }
});
/** One Web API call for the page: only the endpoints this app uses, only on api.spotify.com. */
ipcMain.handle('spotify-api', async (_e, method, apiPath, body) => {
  const allowed = [['GET', '/me'], ['GET', '/me/playlists'], ['GET', '/playlists/'], ['GET', '/me/player'], ['GET', '/me/player/devices'], ['PUT', '/me/player/play'], ['PUT', '/me/player/pause'], ['POST', '/me/player/next'], ['POST', '/me/player/previous'], ['PUT', '/me/player']];
  const bare = String(apiPath).split('?')[0];
  if (!allowed.some(([m, p]) => m === method && (p.endsWith('/') ? bare.startsWith(p) : bare === p))) return { error: 'Not an endpoint this app uses' };
  try {
    const token = await spotifyAccess();
    if (!token) return { error: 'Not logged in', status: 401 };
    const r = await net.fetch('https://api.spotify.com/v1' + apiPath, { method, headers: { Authorization: 'Bearer ' + token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, bypassCustomProtocolHandlers: true });
    const text = await r.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* no body */
    }
    return r.ok ? { data, status: r.status } : { error: (data && data.error && data.error.message) || 'Spotify said ' + r.status, status: r.status };
  } catch (e) {
    return { error: String(e && e.message) };
  }
});

// Beat finder: instrumentals from ccMixter with the licence each listing states. Downloads come only from
// ccmixter.org and are kept in userData/beats/<id> with the licence record beside them.
/** GET from ccmixter.org. Its old server answers with hundreds of kilobytes of headers, which fetch refuses: a plain request with a large header allowance takes them. */
function ccGet(url, max = 80e6, referer = '') {
  return new Promise((resolve, reject) => {
    require('node:https')
      .get(url, { maxHeaderSize: 8 << 20, headers: { 'User-Agent': 'Beatmaker', ...(referer ? { Referer: referer } : {}) }, timeout: 60000 }, (r) => {
        if (r.statusCode !== 200) return void (r.resume(), reject(new Error('ccMixter said ' + r.statusCode)));
        const parts = [];
        let n = 0;
        r.on('data', (d) => ((n += d.length) > max ? r.destroy(new Error('The file is too big')) : parts.push(d)));
        r.on('end', () => resolve(Buffer.concat(parts)));
        r.on('error', reject);
      })
      .on('timeout', function () { this.destroy(new Error('ccMixter did not answer in time')); })
      .on('error', reject);
  });
}
ipcMain.handle('beat-search', async (_e, tags) => {
  try {
    const clean = ['instrumental', ...tags.map((t) => String(t).toLowerCase().replace(/[^a-z0-9_]/g, '')).filter(Boolean)].slice(0, 5);
    const listing = JSON.parse((await ccGet('https://ccmixter.org/api/query?f=json&sort=rank&limit=200&type=all&tags=' + clean.join('+'))).toString('utf8'));
    const retrieved = new Date().toISOString().slice(0, 10);
    const beats = listing
      .map((x) => {
        const file = (x.files || []).find((f) => /^https:\/\/ccmixter\.org\//.test(f.download_url || '') && /mp3/i.test(f.file_name || ''));
        return file && x.license_url ? { id: String(x.upload_id), title: x.upload_name, producer: x.user_real_name || x.user_name, page: x.file_page_url, download: file.download_url, bpm: Number(x.upload_extra && x.upload_extra.bpm) || null, tags: (x.upload_extra && x.upload_extra.usertags) || '', licenseUrl: x.license_url, licenseName: x.license_name, retrieved } : null;
      })
      .filter(Boolean);
    return { beats };
  } catch (e) {
    return { error: String(e && e.message) };
  }
});
ipcMain.handle('beat-fetch', async (_e, beat, record) => {
  try {
    const u = new URL(beat.download);
    if (u.protocol !== 'https:' || u.hostname !== 'ccmixter.org') return { error: 'Not a ccMixter download' };
    const dir = path.join(app.getPath('userData'), 'beats', String(beat.id).replace(/[^0-9a-z]/gi, ''));
    const file = path.join(dir, 'beat.mp3');
    if (!fs.existsSync(file)) {
      // (The site serves a file only to a request that names the track's own page, as its download button does.)
      const page = String(beat.page).startsWith('https://ccmixter.org/') ? beat.page : 'https://ccmixter.org/';
      const bytes = await ccGet(u.href, 60e6, page);
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(file, bytes);
    }
    await fsp.writeFile(path.join(dir, 'LICENCE.txt'), String(record));
    await fsp.writeFile(path.join(dir, 'listing.json'), JSON.stringify(beat, null, 2));
    return { audio: await fsp.readFile(file), folder: dir };
  } catch (e) {
    return { error: String(e && e.message) };
  }
});

// Two-deck mixer: the last session (which songs, grids, cues, who plays what), and separated parts kept per song
// file so a restored session does not separate again. Parts are WAVs in userData/stems/<key of path, size, date>.
const sessionFile = () => path.join(app.getPath('userData'), 'mixer-session.json');
ipcMain.handle('mixer-session-load', async () => {
  try {
    return JSON.parse(await fsp.readFile(sessionFile(), 'utf8'));
  } catch {
    return null;
  }
});
ipcMain.handle('mixer-session-save', async (_e, data) => {
  await fsp.writeFile(sessionFile(), JSON.stringify(data, null, 2));
  return sessionFile();
});
const STEM_NAMES = ['drums', 'bass', 'other', 'vocals'];
async function stemsDir(file) {
  const st = await fsp.stat(file);
  return path.join(app.getPath('userData'), 'stems', crypto.createHash('sha1').update(file + '|' + st.size + '|' + st.mtimeMs).digest('hex').slice(0, 20));
}
ipcMain.handle('stems-cache-get', async (_e, file) => {
  try {
    const dir = await stemsDir(file);
    const out = {};
    for (const n of STEM_NAMES) out[n] = await fsp.readFile(path.join(dir, n + '.wav'));
    return out;
  } catch {
    return null;
  }
});
ipcMain.handle('stems-cache-put', async (_e, file, stems) => {
  try {
    const dir = await stemsDir(file);
    await fsp.mkdir(dir, { recursive: true });
    for (const n of STEM_NAMES) await fsp.writeFile(path.join(dir, n + '.wav'), Buffer.from(stems[n]));
    return dir;
  } catch (e) {
    return null;
  }
});

// The "ears" (vst/ears.py, in the YourMT3+ folder's Python): which of several candidate recordings
// sounds most like a reference, by music-listening models.
ipcMain.handle('ears-ready', () => {
  const root = ymt3Root();
  return !!root && fs.existsSync(path.join(root, 'hf'));
});
/** refs: WAV bytes of the reference clips; cands: for each candidate, WAV bytes of its clips (one per reference clip). */
ipcMain.handle('ears-score', async (_e, refs, cands) => {
  const root = ymt3Root();
  if (!root) return { error: 'The ears are not set up (--ymt3 <folder>)' };
  const tmp = await fsp.mkdtemp(path.join(app.getPath('temp'), 'beatmaker-ears-'));
  try {
    const write = async (name, bytes) => {
      const p = path.join(tmp, name);
      await fsp.writeFile(p, Buffer.from(bytes));
      return p;
    };
    const job = { ref: await Promise.all(refs.map((b, i) => write(`ref${i}.wav`, b))), cands: await Promise.all(cands.map((c, j) => Promise.all(c.map((b, i) => write(`c${j}_${i}.wav`, b))))) };
    await fsp.writeFile(path.join(tmp, 'job.json'), JSON.stringify(job));
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', TEMP: tmp, TMP: tmp };
    const r = await run(path.join(root, 'venv', 'Scripts', 'python.exe'), [path.join(path.dirname(vstScript()), 'ears.py'), root, path.join(tmp, 'job.json')], { spawn: { env } });
    const m = /RESULT (.*)/.exec(r.out);
    if (!m) return { error: `The ears failed: ${r.out.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 240)}` };
    return JSON.parse(m[1]);
  } catch (e) {
    return { error: String(e && e.message) };
  } finally {
    void fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

/** `Beatmaker.exe --pick-sound melody,drums [--plugin X.vst3]`: for each part, open the plugin, choose a sound, close it. */
async function pickSound({ roles, plugin, noWindow }) {
  const py = await findPython();
  if (!py) return log('pick-sound: Python with pedalboard is needed');
  for (const role of roles) {
    const saved = (await vstSounds())[role];
    const target = plugin || (saved && saved.plugin);
    if (!target) return log(`pick-sound: ${role} needs a --plugin path`);
    const r = await run(py[0], [...py.slice(1), vstScript(), 'pick', role, target, vstDir(), ...(noWindow ? ['--no-window'] : [])], { show: true, onLine: (l) => log('vst', l.slice(0, 300)) });
    log('pick-sound', role, 'done', r.code);
  }
}
// Progress of the song being remade, on the taskbar button and in the title.
ipcMain.on('progress', (_e, fraction, label) => {
  if (!win || !busy) return;
  win.setProgressBar(Math.max(0, Math.min(1, Number(fraction) || 0)));
  win.setTitle(`Beatmaker: ${Math.round(fraction * 100)}% ${busy.name}${queue.length ? ` (${queue.length} more to go)` : ''}`);
  void label;
});

// ---------------------------------------------------------------------------------------------
// The page (app://beatmaker/…), cross-origin isolated

async function serveApp(req) {
  const { pathname, search } = new URL(req.url);
  // jsDelivr files through the app's own origin (and the cache): ONNX Runtime needs its code and
  // its worker threads same-origin to run multi-threaded.
  if (pathname.startsWith('/cdn/')) {
    const res = await serveHttps(new Request(`https://cdn.jsdelivr.net/${pathname.slice(5)}${search}`, { method: req.method, headers: req.headers }));
    const headers = new Headers(res.headers);
    headers.set('cross-origin-resource-policy', 'same-origin');
    headers.set('cross-origin-embedder-policy', 'require-corp');
    return new Response(res.body, { status: res.status, headers });
  }
  const rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
  const file = path.normalize(path.join(APP_DIR, rel));
  if (!file.startsWith(APP_DIR)) return new Response('Not found', { status: 404 });
  try {
    const body = await fsp.readFile(file);
    return new Response(body, {
      headers: {
        'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp',
        'cross-origin-resource-policy': 'same-origin',
      },
    });
  } catch {
    return new Response('Not found', { status: 404 });
  }
}

// ---------------------------------------------------------------------------------------------
// Downloads: a disk cache with retries

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'content-length, content-range, accept-ranges, content-type, etag',
  'cross-origin-resource-policy': 'cross-origin',
  'timing-allow-origin': '*',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cacheDir = () => path.join(app.getPath('userData'), 'downloads');
const inflight = new Map();

function cacheKey(href) {
  const u = new URL(href);
  // The app adds ?retry=N to retry a failed module import: the same file.
  u.searchParams.delete('retry');
  return crypto.createHash('sha256').update(u.href).digest('hex');
}

async function readMeta(file) {
  try {
    const m = JSON.parse(await fsp.readFile(file + '.json', 'utf8'));
    const st = await fsp.stat(file);
    return st.size === m.size ? m : null;
  } catch {
    return null;
  }
}

/** Fonts only change how the page looks: never hold it up waiting for them. */
const NICE_TO_HAVE = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);

/** Download a file into the cache, retrying dropped connections and server errors. */
async function download(href, file) {
  await fsp.mkdir(cacheDir(), { recursive: true });
  const tries = NICE_TO_HAVE.has(new URL(href).hostname) ? 1 : 8;
  let last = null;
  for (let attempt = 0; attempt < tries; attempt++) {
    const tmp = `${file}.part${process.pid}-${attempt}`;
    try {
      const res = await net.fetch(href, { bypassCustomProtocolHandlers: true });
      if (res.status >= 500 || res.status === 429 || res.status === 408) throw new Error(`HTTP ${res.status}`);
      // A missing file is an answer, not a failure (the app asks for optional files): pass it on.
      if (!res.ok) return { status: res.status, type: res.headers.get('content-type') ?? 'text/plain', body: Buffer.from(await res.arrayBuffer()) };
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
      const size = (await fsp.stat(tmp)).size;
      const expect = Number(res.headers.get('content-length') ?? 0);
      if (expect && !res.headers.get('content-encoding') && size !== expect) throw new Error(`cut short (${size} of ${expect} bytes)`);
      const meta = { url: href, type: res.headers.get('content-type') ?? 'application/octet-stream', size };
      await fsp.rename(tmp, file);
      await fsp.writeFile(file + '.json', JSON.stringify(meta));
      return meta;
    } catch (e) {
      last = e;
      await fsp.rm(tmp, { force: true }).catch(() => {});
      // Offline: say so now rather than after a minute of retries.
      if (attempt + 1 >= tries || !net.isOnline()) break;
      log('retry', attempt + 1, href, String(e && e.message));
      await sleep(Math.min(20000, 700 * 2 ** attempt));
    }
  }
  throw last ?? new Error('download failed');
}

function serveCached(req, file, meta) {
  const base = { ...CORS, 'content-type': meta.type, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=31536000, immutable' };
  const head = req.method === 'HEAD';
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') ?? '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : Math.max(0, meta.size - Number(range[2]));
    let end = range[1] && range[2] ? Number(range[2]) : meta.size - 1;
    end = Math.min(end, meta.size - 1);
    if (start > end || start >= meta.size) return new Response(null, { status: 416, headers: { ...base, 'content-range': `bytes */${meta.size}` } });
    const body = head ? null : Readable.toWeb(fs.createReadStream(file, { start, end }));
    return new Response(body, { status: 206, headers: { ...base, 'content-range': `bytes ${start}-${end}/${meta.size}`, 'content-length': String(end - start + 1) } });
  }
  const body = head || meta.size === 0 ? null : Readable.toWeb(fs.createReadStream(file));
  return new Response(body, { status: 200, headers: { ...base, 'content-length': String(meta.size) } });
}

async function passThrough(req) {
  const res = await net.fetch(req, { bypassCustomProtocolHandlers: true });
  const headers = new Headers(res.headers);
  headers.set('cross-origin-resource-policy', 'cross-origin');
  if (!headers.has('access-control-allow-origin')) headers.set('access-control-allow-origin', '*');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function serveHttps(req) {
  const url = new URL(req.url);
  if (!CACHED_HOSTS.has(url.hostname)) return passThrough(req);
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...CORS, 'access-control-allow-methods': 'GET, HEAD, OPTIONS', 'access-control-allow-headers': req.headers.get('access-control-request-headers') ?? '*', 'access-control-max-age': '86400' } });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return passThrough(req);
  const key = cacheKey(req.url);
  const file = path.join(cacheDir(), key);
  let meta = await readMeta(file);
  if (!meta) {
    let job = inflight.get(key);
    if (!job) {
      job = download(req.url, file).finally(() => inflight.delete(key));
      inflight.set(key, job);
    }
    let got;
    try {
      got = await job;
    } catch (e) {
      log('failed', req.url, String(e && e.message));
      return new Response(`Download failed: ${e && e.message}`, { status: 503, headers: CORS });
    }
    if (got.body) return new Response(new Uint8Array(got.body), { status: got.status, headers: { ...CORS, 'content-type': got.type } });
    meta = got;
  }
  return serveCached(req, file, meta);
}

// ---------------------------------------------------------------------------------------------
// Window

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#0a0c12',
    title: 'Beatmaker',
    autoHideMenuBar: true,
    show: !cli.options.hidden,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Video export records in real time: never slow the page down in the background.
      backgroundThrottling: false,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('app://')) e.preventDefault();
  });
  win.webContents.on('console-message', (e) => {
    const msg = String(e.message);
    if (e.level === 'error' || e.level === 'warning' || msg.startsWith('[job]')) log('page', e.level, msg.slice(0, 500));
  });
  win.webContents.on('render-process-gone', (_e, d) => {
    log('renderer gone', d.reason);
    if (busy) {
      finished.push({ ...busy, ok: false });
      void fsp.writeFile(path.join(busy.outDir, 'error.txt'), `Beatmaker stopped while remaking ${busy.name} (${d.reason}).\n`).catch(() => {});
      busy = null;
    }
  });
  win.on('closed', () => {
    win = null;
    rendererReady = false;
  });
  // F12 for the developer tools, for when something needs looking into.
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
  void win.loadURL('app://beatmaker/index.html');
}

if (!app.requestSingleInstanceLock()) {
  // Already running: the songs go to that window (second-instance below).
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    const more = parseArgs(argv.slice(1));
    if (more.songs.length) void enqueue(more.songs, more.options);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    protocol.handle('app', serveApp);
    protocol.handle('https', serveHttps);
    log('start', app.getVersion(), process.platform, process.arch, JSON.stringify(cli));
    if (cli.kits) fs.writeFileSync(kitsFile(), path.resolve(cli.kits));
    if (cli.ymt3) fs.writeFileSync(ymt3File(), path.resolve(cli.ymt3));
    if (cli.sep) fs.writeFileSync(sepFile(), path.resolve(cli.sep));
    if (cli.fitPlugin && cli.fitPreset) fs.writeFileSync(fitSoundFile(), JSON.stringify({ plugin: path.resolve(cli.fitPlugin), preset: path.resolve(cli.fitPreset) }));
    else if (cli.fitPreset === 'none') fs.rmSync(fitSoundFile(), { force: true });
    if (cli.pick) {
      void pickSound(cli.pick).finally(() => app.quit());
      return;
    }
    createWindow();
    if (cli.songs.length) void enqueue(cli.songs, cli.options);
  });
  app.on('window-all-closed', () => app.quit());
}
