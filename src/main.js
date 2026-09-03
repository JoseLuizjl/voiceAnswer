const { app, BrowserWindow, ipcMain, globalShortcut, Tray, Menu, nativeImage, desktopCapturer, session, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

let mainWindow;
let tray;
let capturing = false;
let activeShortcut = 'CommandOrControl+Shift+Space';
let codexLoginProcess;
const activeRequests = new Map();
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) app.quit();

const configPath = () => path.join(app.getPath('userData'), 'settings.json');
const memoryPath = () => path.join(app.getPath('userData'), 'conversation-memory.json');

function loadSettings() {
  const defaults = {
    shortcut: activeShortcut,
    responseShortcut: 'CommandOrControl+Shift+Enter',
    language: 'pt',
    transcribeModel: 'gpt-transcribe',
    sttQuality: 'high',
    technicalVocabulary: '',
    responseQuality: 'balanced',
    answerProvider: 'openai',
    ollamaUrl: 'http://127.0.0.1:11434',
    ollamaModel: 'llama3.2',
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
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" rx="9" fill="#5b5cf0"/><path d="M16 7a4 4 0 0 0-4 4v5a4 4 0 0 0 8 0v-5a4 4 0 0 0-4-4Zm-7 9a7 7 0 0 0 14 0h-2a5 5 0 0 1-10 0H9Zm6 7v3h2v-3h-2Z" fill="white"/></svg>`;
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
}

function updateTrayMenu() {
  if (!tray) return;
  tray.setToolTip(capturing ? 'Escuta AI — ouvindo' : 'Escuta AI — pausado');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: capturing ? 'Pausar captura' : 'Iniciar captura', click: toggleCapture },
    { label: 'Abrir Escuta AI', click: () => mainWindow.show() },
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
  mainWindow.on('minimize', event => {
    if (loadSettings().minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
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
  tray.on('click', () => mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show());
  tray.on('double-click', () => mainWindow.show());
  updateTrayMenu();
  registerShortcut(activeShortcut);
  registerResponseShortcut(settings.responseShortcut);
});

app.on('window-all-closed', () => {});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('activate', () => mainWindow?.show());
app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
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

const codexCommand = () => process.platform === 'win32' ? 'codex.exe' : 'codex';

ipcMain.handle('codex:status', () => new Promise(resolve => {
  execFile(codexCommand(), ['login', 'status'], { timeout: 5000 }, (error, stdout, stderr) => {
    const output = `${stdout || ''}${stderr || ''}`;
    resolve({ installed: !error || !String(error.message).includes('ENOENT'), loggedIn: /Logged in using ChatGPT/i.test(output), message: output.trim() });
  });
}));

ipcMain.handle('codex:login', event => {
  if (codexLoginProcess) return { ok: false, error: 'Um login já está em andamento.' };
  try {
    codexLoginProcess = spawn(codexCommand(), ['login', '--device-auth'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const forward = data => event.sender.send('codex:login-output', data.toString());
    codexLoginProcess.stdout.on('data', forward);
    codexLoginProcess.stderr.on('data', forward);
    codexLoginProcess.on('close', code => {
      event.sender.send('codex:login-output', code === 0 ? '\nLogin concluído.' : `\nLogin encerrado com código ${code}.`);
      codexLoginProcess = null;
    });
    codexLoginProcess.on('error', error => { event.sender.send('codex:login-output', `\n${error.message}`); codexLoginProcess = null; });
    return { ok: true };
  } catch (error) {
    codexLoginProcess = null;
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('audio:transcribe', async (_event, { bytes, mimeType, language, requestId }) => {
  const settings = loadSettings();
  const controller = new AbortController();
  if (requestId) activeRequests.set(requestId, { abort: () => controller.abort() });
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
      const response = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: requestController.signal,
        body: JSON.stringify({
          model: settings.ollamaModel || 'llama3.2',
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
    const model = quality === 'fast' ? 'gpt-5.6-luna' : quality === 'quality' ? 'gpt-5.6-sol' : 'gpt-5.6-terra';
    const prompt = `${assistantInstructions}\n\nConversa completa:\n${conversation.map(message => `${message.role === 'assistant' ? 'Assistente' : 'Usuário'}: ${message.content}`).join('\n\n')}\n\nResponda somente com a resposta final. Não use ferramentas.`;
    return new Promise((resolve, reject) => {
      const child = spawn(codexCommand(), ['exec', '--ephemeral', '--ignore-rules', '--sandbox', 'read-only', '--skip-git-repo-check', '--color', 'never', '-m', model, '-'], { cwd: app.getPath('userData'), stdio: ['pipe', 'pipe', 'pipe'] });
      if (requestId) activeRequests.set(requestId, { kill: () => child.kill('SIGTERM') });
      let output = '';
      let errors = '';
      child.stdout.on('data', data => { output += data.toString(); });
      child.stderr.on('data', data => { errors += data.toString(); });
      child.on('error', () => reject(new Error('Codex CLI não encontrado. Instale o Codex e conecte sua conta ChatGPT.')));
      child.on('close', code => { if (requestId) activeRequests.delete(requestId); code === 0 ? resolve(output.trim()) : reject(new Error(code === null ? 'Resposta interrompida.' : errors.trim() || `Codex encerrou com código ${code}.`)); });
      child.stdin.end(prompt);
    });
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
