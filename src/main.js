const { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, nativeImage, desktopCapturer, session, safeStorage, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const AdmZip = require('adm-zip');

let mainWindow;
let tray;
let capturing = false;
let activeShortcut = 'CommandOrControl+Shift+Space';
let codexLogin;
let whisperSetup = Promise.resolve();
const activeRequests = new Map();
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) app.quit();

const configPath = () => path.join(app.getPath('userData'), 'settings.json');
const memoryPath = () => path.join(app.getPath('userData'), 'conversation-memory.json');
const codexAuthPath = () => path.join(app.getPath('userData'), 'codex-oauth.json');
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_REDIRECT_URI = 'http://localhost:1455/auth/callback';
const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const whisperPath = () => path.join(app.getPath('userData'), 'whisper.cpp');
const WHISPER_WIN_URL = 'https://github.com/ggml-org/whisper.cpp/releases/download/b4938/whisper-bin-x64.zip';
const WHISPER_WIN_SHA256 = 'c2a4b60edb11f7e11a9191ffb50929535527d4d91c9903dbe3e554583bbbc63d';
const WHISPER_MODELS = {
  tiny: { file: 'ggml-tiny-q8_0.bin', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny-q8_0.bin?download=true', sha1: '19e8118f6652a650569f5a949d962154e01571d9' },
  base: { file: 'ggml-base.bin', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin?download=true', sha1: '465707469ff3a37a2b9b8d8f89f2f99de7299dac' },
  small: { file: 'ggml-small-q5_1.bin', url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin?download=true', sha1: '6fe57ddcfdd1c6b07cdcc73aaf620810ce5fc771' }
};

function loadSettings() {
  const defaults = {
    shortcut: activeShortcut,
    responseShortcut: 'CommandOrControl+Shift+Enter',
    language: 'pt',
    transcribeModel: 'gpt-transcribe',
    sttProvider: 'local',
    localWhisperModel: 'tiny',
    sttQuality: 'high',
    technicalVocabulary: '',
    responseQuality: 'balanced',
    answerProvider: 'openai',
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'llama3.2',
    // A interface e o fluxo principal pressupõem respostas durante a captura.
    // Manter estes padrões alinhados evita que uma instalação nova pareça
    // "ouvir, mas não responder" até a captura ser encerrada.
    autoAnswer: true,
    questionsOnly: false,
    answerOnStop: true,
    minimizeToTray: true,
    pauseDuration: 900,
    launchAtLogin: false,
    systemPrompt: 'Responda em português, de forma clara e curta. Use apenas o contexto transcrito. Se não houver pergunta, faça um resumo útil em uma frase.'
  };
  try {
    return { ...defaults, ...JSON.parse(fs.readFileSync(configPath(), 'utf8')) };
  } catch {
    return defaults;
  }
}

function saveSettings(next) {
  const current = loadSettings();
  const merged = { ...current, ...next };
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(merged, null, 2));
  return merged;
}

function readApiKey() {
  const settings = loadSettings();
  if (!settings.apiKey) return '';
  try {
    return safeStorage.isEncryptionAvailable()
      ? safeStorage.decryptString(Buffer.from(settings.apiKey, 'base64'))
      : '';
  } catch {
    return '';
  }
}

function writeApiKey(value) {
  if (!value) {
    const settings = loadSettings();
    delete settings.apiKey;
    saveSettings(settings);
    return;
  }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('A criptografia segura do sistema não está disponível.');
  saveSettings({ apiKey: safeStorage.encryptString(value).toString('base64') });
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function setCaptureState(value) {
  capturing = Boolean(value);
  send('capture-command', capturing ? 'start' : 'stop');
  updateTrayMenu();
}

function toggleCapture() {
  setCaptureState(!capturing);
  if (mainWindow) mainWindow.show();
}

function registerShortcut(accelerator) {
  globalShortcut.unregisterAll();
  if (!globalShortcut.register(accelerator, toggleCapture)) {
    globalShortcut.register(activeShortcut, toggleCapture);
    return { ok: false, shortcut: activeShortcut, error: 'Atalho já está em uso por outro aplicativo.' };
  }
  activeShortcut = accelerator;
  return { ok: true, shortcut: accelerator };
}

function registerResponseShortcut(accelerator) {
  if (!accelerator || !globalShortcut.register(accelerator, () => {
    send('capture-command', 'answer-now');
    mainWindow?.show();
  })) return false;
  return true;
}

function trayIcon() {
  const svg = fs.readFileSync(path.join(__dirname, 'assets', 'app-icon.svg'));
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${svg.toString('base64')}`).resize({ width: 32, height: 32 });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setToolTip(capturing ? 'Escuta AI — ouvindo' : 'Escuta AI — pausado');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: capturing ? 'Pausar captura' : 'Iniciar captura', click: toggleCapture },
    { label: 'Abrir Escuta AI', click: showMainWindow },
    { type: 'separator' },
    { label: 'Sair', click: () => { app.isQuitting = true; app.quit(); } }
  ]));
}

function createWindow() {
  const startHidden = process.argv.includes('--hidden');
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 940,
    minHeight: 650,
    backgroundColor: '#0e1018',
    title: 'Escuta AI',
    icon: trayIcon(),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false
    }
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.once('ready-to-show', () => { if (!startHidden) mainWindow.show(); });
  mainWindow.on('close', (event) => {
    if (!app.isQuitting && loadSettings().minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

async function openAI(pathname, options) {
  const key = readApiKey();
  if (!key) throw new Error('Configure sua chave da OpenAI em Ajustes.');
  const response = await fetch(`https://api.openai.com/v1/${pathname}`, {
    ...options,
    headers: { Authorization: `Bearer ${key}`, ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error?.message || `Falha na OpenAI (${response.status}).`);
  return data;
}

app.whenReady().then(() => {
  const settings = loadSettings();
  activeShortcut = settings.shortcut;

  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      callback({ video: sources[0], audio: 'loopback' });
    } catch {
      callback({});
    }
  }, { useSystemPicker: false });

  createWindow();
  tray = new Tray(trayIcon());
  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);
  updateTrayMenu();
  registerShortcut(activeShortcut);
  registerResponseShortcut(settings.responseShortcut);
});

app.on('window-all-closed', () => {
  if (!app.isQuitting) app.quit();
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('activate', showMainWindow);
app.on('second-instance', () => {
  if (!mainWindow) return;
  showMainWindow();
});

ipcMain.handle('settings:get', () => {
  const settings = loadSettings();
  delete settings.apiKey;
  return { ...settings, hasApiKey: Boolean(readApiKey()), platform: process.platform };
});

ipcMain.handle('settings:save', (_event, payload) => {
  if (typeof payload.apiKey === 'string' && payload.apiKey.trim()) writeApiKey(payload.apiKey.trim());
  if (payload.removeApiKey) writeApiKey('');
  const clean = { ...payload };
  delete clean.apiKey;
  delete clean.removeApiKey;
  const saved = saveSettings(clean);
  app.setLoginItemSettings({ openAtLogin: Boolean(saved.launchAtLogin), args: ['--hidden'] });
  const shortcutResult = registerShortcut(saved.shortcut || activeShortcut);
  const responseShortcut = saved.responseShortcut || 'CommandOrControl+Shift+Enter';
  const responseShortcutOk = registerResponseShortcut(responseShortcut);
  saveSettings({ shortcut: shortcutResult.shortcut });
  return { ...saved, ...shortcutResult, responseShortcutOk, hasApiKey: Boolean(readApiKey()) };
});

ipcMain.handle('capture:set-state', (_event, value) => {
  capturing = Boolean(value);
  updateTrayMenu();
  return capturing;
});

ipcMain.handle('request:cancel', (_event, requestId) => {
  const request = activeRequests.get(requestId);
  if (!request) return false;
  request.abort?.();
  request.kill?.();
  activeRequests.delete(requestId);
  return true;
});

ipcMain.handle('memory:get', () => {
  try {
    const data = JSON.parse(fs.readFileSync(memoryPath(), 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
});

ipcMain.handle('memory:save', (_event, history) => {
  if (!Array.isArray(history)) throw new Error('Memória inválida.');
  fs.mkdirSync(path.dirname(memoryPath()), { recursive: true });
  fs.writeFileSync(memoryPath(), JSON.stringify(history, null, 2));
  return true;
});

ipcMain.handle('memory:clear', () => {
  try { fs.unlinkSync(memoryPath()); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return true;
});

ipcMain.handle('ollama:list-models', async (_event, requestedUrl) => {
  const settings = loadSettings();
  const baseUrl = String(requestedUrl || settings.ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(`${baseUrl}/api/tags`, { signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Ollama respondeu com status ${response.status}.`);
    return { ok: true, models: (data.models || []).map(model => ({ name: model.name || model.model, size: model.size || 0 })) };
  } catch (error) {
    const message = error.name === 'AbortError'
      ? 'O Ollama não respondeu em 5 segundos.'
      : 'Não foi possível consultar o Ollama. Confirme que ele está aberto.';
    return { ok: false, models: [], error: message };
  } finally {
    clearTimeout(timeout);
  }
});

function decodeJwt(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')); } catch { return {}; }
}

function accountIdFromTokens(tokens) {
  const claims = decodeJwt(tokens.id_token || tokens.access_token || '');
  const auth = claims['https://api.openai.com/auth'] || {};
  return claims.chatgpt_account_id || auth.chatgpt_account_id || auth.chatgpt_account?.id || claims.organizations?.[0]?.id || '';
}

function readCodexAuth() {
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    const encrypted = JSON.parse(fs.readFileSync(codexAuthPath(), 'utf8'));
    return JSON.parse(safeStorage.decryptString(Buffer.from(encrypted.value, 'base64')));
  } catch { return null; }
}

function writeCodexAuth(tokens) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('A criptografia segura do sistema não está disponível.');
  fs.mkdirSync(path.dirname(codexAuthPath()), { recursive: true });
  fs.writeFileSync(codexAuthPath(), JSON.stringify({ value: safeStorage.encryptString(JSON.stringify(tokens)).toString('base64') }), { mode: 0o600 });
}

async function exchangeCodexToken(params) {
  const response = await fetch(CODEX_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error_description || data.error || 'Não foi possível concluir a autenticação OpenAI.');
  return data;
}

async function freshCodexAuth() {
  const current = readCodexAuth();
  if (!current) throw new Error('Conecte sua conta ChatGPT para usar a assinatura.');
  if (current.accessToken && current.expiresAt > Date.now() + 120000) return current;
  if (!current.refreshToken) throw new Error('Sua sessão ChatGPT expirou. Conecte a conta novamente.');
  const tokens = await exchangeCodexToken({ grant_type: 'refresh_token', refresh_token: current.refreshToken, client_id: CODEX_CLIENT_ID });
  const next = { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || current.refreshToken, accountId: accountIdFromTokens(tokens) || current.accountId || '', expiresAt: Date.now() + Number(tokens.expires_in || 3600) * 1000 };
  writeCodexAuth(next);
  return next;
}

ipcMain.handle('codex:status', () => {
  const auth = readCodexAuth();
  return { loggedIn: Boolean(auth?.refreshToken), expiring: Boolean(auth && auth.expiresAt <= Date.now() + 120000) };
});

ipcMain.handle('codex:login', async event => {
  if (codexLogin) return { ok: false, error: 'Um login já está em andamento.' };
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(24).toString('hex');
  const sendLogin = text => event.sender.send('codex:login-output', text);
  try {
    const server = http.createServer(async (request, response) => {
      const url = new URL(request.url, CODEX_REDIRECT_URI);
      if (url.pathname !== '/auth/callback') { response.writeHead(404); response.end(); return; }
      const code = url.searchParams.get('code');
      const returnedState = url.searchParams.get('state');
      const oauthError = url.searchParams.get('error');
      if (returnedState !== state) {
        response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<h2>Autenticação não concluída</h2><p>Volte ao Escuta AI e tente novamente.</p>');
        sendLogin('\nFalha no retorno OAuth: estado inválido.');
        return;
      }
      if (oauthError) {
        response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<h2>Autenticação não concluída</h2><p>Volte ao Escuta AI e tente novamente.</p>');
        sendLogin(`\nFalha no retorno OAuth: ${oauthError}.`);
        codexLogin?.finish();
        return;
      }
      if (!code) {
        response.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<h2>Autenticação não concluída</h2><p>Volte ao Escuta AI e tente novamente.</p>');
        sendLogin('\nFalha no retorno OAuth: código ausente.');
        return;
      }
      try {
        const tokens = await exchangeCodexToken({ grant_type: 'authorization_code', code, redirect_uri: CODEX_REDIRECT_URI, client_id: CODEX_CLIENT_ID, code_verifier: verifier });
        writeCodexAuth({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token, accountId: accountIdFromTokens(tokens), expiresAt: Date.now() + Number(tokens.expires_in || 3600) * 1000 });
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<h2>Autenticação concluída</h2><p>Você pode fechar esta janela e voltar ao Escuta AI.</p><script>window.close()</script>');
        sendLogin('\nConta ChatGPT conectada com sucesso.');
      } catch (error) {
        response.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<h2>Falha ao concluir autenticação</h2><p>Volte ao Escuta AI e tente novamente.</p>');
        sendLogin(`\n${error.message}`);
      } finally { codexLogin?.finish(); }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(1455, '127.0.0.1', resolve); });
    const timeout = setTimeout(() => { sendLogin('\nO login expirou; tente novamente.'); finish(); }, 5 * 60 * 1000);
    const finish = () => { clearTimeout(timeout); server.close(); codexLogin = null; };
    codexLogin = { finish };
    const authorize = new URL('https://auth.openai.com/oauth/authorize');
    authorize.search = new URLSearchParams({ response_type: 'code', client_id: CODEX_CLIENT_ID, redirect_uri: CODEX_REDIRECT_URI, scope: 'openid profile email offline_access', code_challenge: challenge, code_challenge_method: 'S256', state, id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true', originator: 'escuta-ai' }).toString();
    sendLogin('Abrindo o navegador para conectar sua conta ChatGPT…\n');
    await shell.openExternal(authorize.toString());
    return { ok: true };
  } catch (error) {
    codexLogin?.finish();
    codexLogin = null;
    return { ok: false, error: error.code === 'EADDRINUSE' ? 'A porta local 1455 está ocupada. Feche outro login Codex/OpenCode e tente novamente.' : error.message };
  }
});

async function downloadFile(url, destination, expectedHash, algorithm = 'sha256') {
  const temporary = `${destination}.download`;
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`Não foi possível baixar o recurso local (${response.status}).`);
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temporary));
  const hash = crypto.createHash(algorithm).update(fs.readFileSync(temporary)).digest('hex');
  if (hash !== expectedHash) { fs.unlinkSync(temporary); throw new Error('A verificação de segurança do download local falhou.'); }
  fs.renameSync(temporary, destination);
}

function findWhisperCli(directory) {
  const names = process.platform === 'win32' ? ['whisper-cli.exe', 'main.exe'] : ['whisper-cli', 'main'];
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  for (const name of names) {
    for (const entry of entries) {
      if (entry.isFile() && entry.name === name) return path.join(directory, entry.name);
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const found = findWhisperCli(path.join(directory, entry.name));
        if (found && path.basename(found) === name) return found;
      }
    }
  }
  return '';
}

async function ensureWhisperUnlocked(modelName) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('O STT local automático está disponível nesta versão para Windows 64 bits.');
  const root = whisperPath();
  const binaryRoot = path.join(root, 'bin');
  const modelsRoot = path.join(root, 'models');
  fs.mkdirSync(binaryRoot, { recursive: true });
  fs.mkdirSync(modelsRoot, { recursive: true });
  let executable = findWhisperCli(binaryRoot);
  if (!executable) {
    const archive = path.join(root, 'whisper-bin-x64.zip');
    await downloadFile(WHISPER_WIN_URL, archive, WHISPER_WIN_SHA256);
    new AdmZip(archive).extractAllTo(binaryRoot, true);
    fs.unlinkSync(archive);
    executable = findWhisperCli(binaryRoot);
    if (!executable) throw new Error('O pacote Whisper.cpp não contém o executável esperado.');
  }
  const model = WHISPER_MODELS[modelName] || WHISPER_MODELS.tiny;
  const modelPath = path.join(modelsRoot, model.file);
  if (!fs.existsSync(modelPath)) await downloadFile(model.url, modelPath, model.sha1, 'sha1');
  return { executable, modelPath };
}

function ensureWhisper(modelName) {
  const job = whisperSetup.then(() => ensureWhisperUnlocked(modelName));
  whisperSetup = job.catch(() => {});
  return job;
}

function runWhisper({ executable, modelPath, wavPath, language, prompt, requestId }) {
  return new Promise((resolve, reject) => {
    const outputBase = wavPath.slice(0, -4);
    const args = ['-m', modelPath, '-f', wavPath, '-l', language === 'auto' ? 'auto' : language || 'pt', '-t', String(Math.max(2, Math.min(6, os.cpus().length - 1))), '-nt', '-otxt', '-of', outputBase];
    if (prompt) args.push('--prompt', prompt);
    const child = spawn(executable, args, { windowsHide: true });
    if (requestId) activeRequests.set(requestId, { kill: () => child.kill('SIGTERM') });
    let errors = '';
    let output = '';
    child.stderr.on('data', data => { errors += data.toString(); });
    child.stdout.on('data', data => { output += data.toString(); });
    child.on('error', error => reject(error));
    child.on('close', code => {
      if (code !== 0) { reject(new Error(code === null ? 'Transcrição interrompida.' : errors.trim() || output.trim() || `Whisper encerrou com código ${code}.`)); return; }
      try { resolve(fs.readFileSync(`${outputBase}.txt`, 'utf8').trim()); } catch { reject(new Error('O Whisper não retornou uma transcrição.')); }
    });
  });
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyGlossary(text, vocabulary) {
  let corrected = text;
  for (const line of String(vocabulary || '').split(/[\n;]/)) {
    const [canonical, aliases] = line.split(/\s*(?:=|=>)\s*/, 2).map(part => part?.trim());
    if (!canonical || !aliases) continue;
    for (const alias of aliases.split(',').map(item => item.trim()).filter(Boolean)) {
      corrected = corrected.replace(new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegExp(alias)}(?=$|[^\\p{L}\\p{N}_])`, 'giu'), (_match, prefix) => `${prefix}${canonical}`);
    }
  }
  return corrected;
}

function isOllamaCloudModel(model) {
  return /:cloud$/i.test(String(model || '').trim());
}

async function resolveOllamaLocalModel(baseUrl, selectedModel, signal) {
  if (!isOllamaCloudModel(selectedModel)) return selectedModel || 'llama3.2';
  const response = await fetch(`${baseUrl}/api/tags`, { signal });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Ollama respondeu com status ${response.status}.`);
  const localModel = (data.models || []).find(model => !isOllamaCloudModel(model.name));
  if (!localModel?.name) throw new Error('O modelo selecionado é do Ollama Cloud e não há nenhum modelo local instalado. Execute `ollama pull qwen3.5:0.8b` ou entre no Ollama Cloud com `ollama signin`.');
  return localModel.name;
}

ipcMain.handle('audio:transcribe', async (_event, { bytes, mimeType, language, requestId }) => {
  const settings = loadSettings();
  const controller = new AbortController();
  if (requestId) activeRequests.set(requestId, { abort: () => controller.abort() });
  if (settings.sttProvider === 'local') {
    if (!mimeType?.includes('wav')) throw new Error('O áudio local não pôde ser convertido para WAV.');
    const wavPath = path.join(os.tmpdir(), `escuta-ai-${crypto.randomUUID()}.wav`);
    const outputPath = `${wavPath.slice(0, -4)}.txt`;
    try {
      fs.writeFileSync(wavPath, Buffer.from(bytes));
      const whisper = await ensureWhisper(settings.localWhisperModel || 'tiny');
      let previousText = '';
      try {
        const memory = JSON.parse(fs.readFileSync(memoryPath(), 'utf8'));
        previousText = memory.slice(-4).map(item => item.text).join(' ').slice(-800);
      } catch {}
      const vocabulary = String(settings.technicalVocabulary || '').trim();
      const glossaryTerms = vocabulary.split(/[\n;]/).map(line => line.split(/\s*(?:=|=>)\s*/, 1)[0].trim()).filter(Boolean).join(', ');
      const prompt = [
        'A fala é principalmente português brasileiro, mas alterna naturalmente com inglês técnico, gírias, nomes de produtos, programação, siglas e APIs. Não traduza, não explique e preserve a grafia/capitalização dos termos técnicos.',
        glossaryTerms ? `Glossário com a grafia correta: ${glossaryTerms}.` : '',
        previousText ? `Contexto anterior: ${previousText}` : ''
      ].filter(Boolean).join(' ');
      const transcript = await runWhisper({ ...whisper, wavPath, language, prompt: prompt.slice(0, 1600), requestId });
      return applyGlossary(transcript, vocabulary);
    } finally {
      if (requestId) activeRequests.delete(requestId);
      try { fs.unlinkSync(wavPath); } catch {}
      try { fs.unlinkSync(outputPath); } catch {}
    }
  }
  const extension = mimeType?.includes('ogg') ? 'ogg' : mimeType?.includes('mp4') ? 'm4a' : 'webm';
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mimeType || 'audio/webm' }), `audio.${extension}`);
  const model = settings.sttQuality === 'fast' ? 'gpt-4o-mini-transcribe' : 'gpt-transcribe';
  form.append('model', model);
  if (language && language !== 'auto') form.append('language', language);
  let previousText = '';
  try {
    const memory = JSON.parse(fs.readFileSync(memoryPath(), 'utf8'));
    previousText = memory.slice(-6).map(item => item.text).join(' ').slice(-1400);
  } catch {}
  const languageHint = language === 'pt'
    ? 'The audio is mainly Brazilian Portuguese and may switch naturally to English for technical terms, product names, acronyms, APIs, code, and abbreviations.'
    : 'The audio may contain technical terms, product names, acronyms, APIs, code, abbreviations, and language switching.';
  const vocabulary = String(settings.technicalVocabulary || '').trim();
  const transcriptionPrompt = [
    languageHint,
    'Preserve questions, punctuation, acronyms, letter casing, numbers, and technical terminology exactly when audible. Do not omit short utterances.',
    vocabulary ? `Preferred vocabulary and spellings: ${vocabulary}` : '',
    previousText ? `Previous transcript for continuity: ${previousText}` : ''
  ].filter(Boolean).join('\n');
  form.append('prompt', transcriptionPrompt.slice(0, 4000));
  form.append('response_format', 'json');
  try {
    const result = await openAI('audio/transcriptions', { method: 'POST', body: form, signal: controller.signal });
    return result.text?.trim() || '';
  } finally {
    if (requestId) activeRequests.delete(requestId);
  }
});

ipcMain.handle('ai:answer', async (_event, { transcript, history, focusText, customPrompt, requestId }) => {
  const settings = loadSettings();
  const requestController = new AbortController();
  if (requestId) activeRequests.set(requestId, { abort: () => requestController.abort() });
  const quality = settings.responseQuality || 'balanced';
  const assistantInstructions = `${settings.systemPrompt}\n\nRegras fixas: interprete corretamente transcrições de reuniões, chamadas e vídeos. Identifique perguntas mesmo sem pontuação perfeita. Preserve termos técnicos, siglas e nomes. Responda diretamente à fala em foco, usando a memória apenas como contexto. Não invente conteúdo que não esteja na transcrição.`;
  const conversation = (history || []).flatMap(item => {
    const messages = [{ role: 'user', content: `[${item.speaker || 'Áudio'}] ${item.text}` }];
    if (item.answer) messages.push({ role: 'assistant', content: item.answer });
    return messages;
  });
  if (!conversation.length) conversation.push({ role: 'user', content: transcript });
  if (focusText) {
    const instruction = customPrompt?.trim() || 'Responda especificamente ao conteúdo selecionado.';
    conversation.push({ role: 'user', content: `Instrução para esta resposta:\n${instruction}\n\nTrecho selecionado:\n${focusText}\n\nUse toda a memória da conversa como contexto, mas concentre a resposta no trecho selecionado e na instrução acima.` });
  }
  if (settings.answerProvider === 'ollama') {
    const timeout = setTimeout(() => requestController.abort(), 120000);
    try {
      const baseUrl = String(settings.ollamaUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      const model = await resolveOllamaLocalModel(baseUrl, settings.ollamaModel, requestController.signal);
      const response = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: requestController.signal,
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: assistantInstructions },
            ...conversation
          ],
          stream: true,
          keep_alive: '30m',
          options: {
            temperature: quality === 'quality' ? 0.1 : 0.2,
            num_ctx: quality === 'fast' ? 8192 : quality === 'quality' ? 32768 : 16384,
            num_predict: quality === 'fast' ? 180 : quality === 'quality' ? 500 : 300
          }
        })
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        if (response.status === 401 || response.status === 403) {
          const cloud = String(settings.ollamaModel || '').includes(':cloud');
          throw new Error(cloud
            ? `O modelo ${settings.ollamaModel} é do Ollama Cloud e exige login. Escolha um modelo local ou execute \`ollama pull gemma3:1b\`.`
            : 'O Ollama recusou a solicitação. Verifique a conta, o modelo e o endereço configurados.');
        }
        throw new Error(data.error || `Ollama respondeu com status ${response.status}.`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      let answer = '';
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const data = JSON.parse(line);
          const delta = data.message?.content || '';
          if (delta) { answer += delta; _event.sender.send('ai:answer-delta', { requestId, delta }); }
        }
        if (done) break;
      }
      return answer.trim();
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('O Ollama demorou mais de 2 minutos para responder.');
      if (error.cause?.code === 'ECONNREFUSED' || error.message === 'fetch failed') {
        throw new Error('Não foi possível conectar ao Ollama. Confirme que ele está aberto e executando.');
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      if (requestId) activeRequests.delete(requestId);
    }
  }
  if (settings.answerProvider === 'codex') {
    try {
    const profile = quality === 'fast'
      ? { model: 'gpt-5.5', maxTokens: 260 }
      : quality === 'quality' ? { model: 'gpt-5.5', maxTokens: 650 } : { model: 'gpt-5.5', maxTokens: 400 };
    const auth = await freshCodexAuth();
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      originator: 'escuta-ai',
      'User-Agent': `Escuta-AI/${app.getVersion()}`
    };
    if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;
    const response = await fetch('https://chatgpt.com/backend-api/codex/responses', {
      method: 'POST', signal: requestController.signal, headers,
      body: JSON.stringify({ model: profile.model, instructions: assistantInstructions, input: conversation, max_output_tokens: profile.maxTokens, store: false, stream: true })
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error?.message || data.detail || `Falha na assinatura ChatGPT (${response.status}).`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let answer = '';
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const events = buffer.split('\n\n');
      buffer = events.pop() || '';
      for (const eventBlock of events) {
        const dataLine = eventBlock.split('\n').find(line => line.startsWith('data: '));
        if (!dataLine || dataLine === 'data: [DONE]') continue;
        const data = JSON.parse(dataLine.slice(6));
        if (data.type === 'response.output_text.delta' && data.delta) {
          answer += data.delta;
          _event.sender.send('ai:answer-delta', { requestId, delta: data.delta });
        }
      }
      if (done) break;
    }
    return answer.trim();
    } finally {
      if (requestId) activeRequests.delete(requestId);
    }
  }
  const openAIProfile = {
    fast: { model: 'gpt-5.6-luna', effort: 'none', maxTokens: 260 },
    balanced: { model: 'gpt-5.6-terra', effort: 'low', maxTokens: 400 },
    quality: { model: 'gpt-5.6-sol', effort: 'medium', maxTokens: 650 }
  }[quality] || { model: 'gpt-5.6-terra', effort: 'low', maxTokens: 400 };
  try {
    const key = readApiKey();
    if (!key) throw new Error('Configure sua chave da OpenAI em Ajustes.');
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      signal: requestController.signal,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
      model: openAIProfile.model,
      instructions: assistantInstructions,
      input: conversation,
      reasoning: { effort: openAIProfile.effort },
      text: { verbosity: quality === 'quality' ? 'medium' : 'low' },
      max_output_tokens: openAIProfile.maxTokens,
      store: false,
      stream: true,
      prompt_cache_key: 'escuta-ai-conversation'
      })
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error?.message || `Falha na OpenAI (${response.status}).`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let answer = '';
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
      const events = buffer.split('\n\n');
      buffer = events.pop() || '';
      for (const eventBlock of events) {
        const dataLine = eventBlock.split('\n').find(line => line.startsWith('data: '));
        if (!dataLine || dataLine === 'data: [DONE]') continue;
        const data = JSON.parse(dataLine.slice(6));
        if (data.type === 'response.output_text.delta' && data.delta) {
          answer += data.delta;
          _event.sender.send('ai:answer-delta', { requestId, delta: data.delta });
        }
      }
      if (done) break;
    }
    return answer.trim();
  } finally {
    if (requestId) activeRequests.delete(requestId);
  }
});
