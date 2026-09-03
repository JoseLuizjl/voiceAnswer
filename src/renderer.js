const state = { active: false, mode: 'all', pipelines: [], streams: [], audioContext: null, animation: null, visualizerBars: [], audioBarData: new Uint8Array(64), lastAudioFrame: 0, captureStartedAt: 0, timer: null, history: [], selectedHistory: new Set(), settings: null, busy: false, answerQueue: [], answering: false, currentSttRequest: null, currentAnswerRequest: null, streamingText: '', answerTarget: 'auto' };
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

marked.use({ gfm: true, breaks: true });

function markdownHtml(text) {
  const source = String(text || '').replace(/^\uFEFF/, '');
  return DOMPurify.sanitize(marked.parse(source), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['style', 'onerror', 'onclick']
  });
}

function enhanceRichContent(root) {
  root.querySelectorAll('pre code').forEach(code => {
    if (!code.dataset.highlighted) hljs.highlightElement(code);
    const pre = code.parentElement;
    if (!pre.querySelector('.copy-code')) {
      const button = document.createElement('button');
      button.className = 'copy-code';
      button.type = 'button';
      button.textContent = 'Copiar';
      button.addEventListener('click', async event => {
        event.stopPropagation();
        await navigator.clipboard.writeText(code.textContent);
        button.textContent = 'Copiado';
        setTimeout(() => { button.textContent = 'Copiar'; }, 1400);
      });
      pre.appendChild(button);
    }
  });
  root.querySelectorAll('a').forEach(link => { link.target = '_blank'; link.rel = 'noreferrer noopener'; });
  renderMathInElement(root, {
    delimiters: [
      { left: '$$', right: '$$', display: true },
      { left: '\\[', right: '\\]', display: true },
      { left: '\\(', right: '\\)', display: false },
      { left: '$', right: '$', display: false }
    ],
    throwOnError: false,
    ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code']
  });
}

function renderAssistant(root, text) {
  root.className = root.id === 'answer' ? 'answer-content rich-content' : root.className;
  root.classList.remove('streaming-output');
  root.innerHTML = markdownHtml(text);
  root.classList.add('rich-content');
  enhanceRichContent(root);
}

function showError(message = '') {
  $('#errorBox').textContent = message;
  $('#errorBox').classList.toggle('hidden', !message);
}

function renderBars() {
  const root = $('#visualizer');
  root.innerHTML = Array.from({ length: 52 }, (_, i) => `<span style="height:${8 + (i % 5) * 4}px"></span>`).join('');
  state.visualizerBars = [...root.children];
}

function animateAudio(timestamp = 0) {
  if (!state.pipelines.length) return;
  state.animation = requestAnimationFrame(animateAudio);
  if (timestamp - state.lastAudioFrame < 50) return;
  state.lastAudioFrame = timestamp;
  const barValues = state.audioBarData;
  barValues.fill(0);
  for (const pipeline of state.pipelines) {
    pipeline.analyser.getByteFrequencyData(pipeline.frequencyData);
    pipeline.frequencyData.forEach((value, index) => { barValues[index] = Math.max(barValues[index], value); });
    detectPause(pipeline);
  }
  state.visualizerBars.forEach((bar, index) => {
    const value = barValues[Math.floor(index * barValues.length / 52)] || 0;
    bar.style.height = `${8 + value * .22}px`;
  });
}

function detectPause(pipeline) {
  if (!state.active || pipeline.rotating) return;
  const samples = pipeline.timeData;
  pipeline.analyser.getByteTimeDomainData(samples);
  let energy = 0;
  for (const sample of samples) {
    const normalized = (sample - 128) / 128;
    energy += normalized * normalized;
  }
  const rms = Math.sqrt(energy / samples.length);
  const now = performance.now();
  // O ruído de fundo varia muito entre microfones e áudio comprimido de chamadas.
  // Um piso adaptativo preserva vozes baixas sem disparar continuamente com ruído.
  if (!pipeline.speaking) pipeline.noiseFloor = pipeline.noiseFloor * .97 + rms * .03;
  const threshold = Math.min(.045, Math.max(.007, pipeline.noiseFloor * 2.2));
  const voiceDetected = rms > threshold;

  if (voiceDetected) {
    pipeline.voiceFrames += 1;
    if (pipeline.voiceFrames >= 2) pipeline.speaking = true;
    pipeline.silenceStarted = null;
  } else if (pipeline.speaking) {
    pipeline.voiceFrames = 0;
    if (!pipeline.silenceStarted) pipeline.silenceStarted = now;
    if (now - pipeline.silenceStarted >= Number(state.settings.pauseDuration || 900)) rotateSegment(pipeline);
  } else {
    pipeline.voiceFrames = 0;
  }

  // Impede arquivos excessivamente longos quando não há uma pausa clara.
  if (pipeline.speaking && now - pipeline.segmentStarted >= 30000) rotateSegment(pipeline);
  // Descarta e renova gravações de silêncio para que uma fala após muito tempo
  // parada não gere um arquivo enorme ou ultrapasse limites da API.
  if (!pipeline.speaking && now - pipeline.segmentStarted >= 15000) rotateSegment(pipeline);
}

async function systemStream() {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  stream.getVideoTracks().forEach(track => track.stop());
  if (!stream.getAudioTracks().length) throw new Error('O sistema não forneceu áudio. No Linux, habilite PipeWire; no Windows, selecione uma tela com áudio.');
  return stream;
}

async function microphoneStream() {
  return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1, sampleRate: 48000 }, video: false });
}

async function buildCaptureStream() {
  const sources = [];
  if (state.mode === 'all' || state.mode === 'system') sources.push({ stream: await systemStream(), source: 'pc' });
  if (state.mode === 'all' || state.mode === 'microphone') sources.push({ stream: await microphoneStream(), source: 'mic' });
  state.streams = sources.map(item => item.stream);
  state.audioContext = new AudioContext();
  return sources.map(item => {
    const analyser = state.audioContext.createAnalyser();
    analyser.fftSize = 128;
    state.audioContext.createMediaStreamSource(item.stream).connect(analyser);
    return { ...item, analyser, frequencyData: new Uint8Array(analyser.frequencyBinCount), timeData: new Uint8Array(analyser.fftSize), recorder: null, speaking: false, silenceStarted: null, segmentStarted: 0, rotating: false, noiseFloor: .004, voiceFrames: 0 };
  });
}

function preferredMimeType() {
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type)) || '';
}

async function startCapture() {
  if (state.active) return;
  showError();
  if (!state.settings?.hasApiKey) {
    navigate('settings');
    showError('Configure uma chave da OpenAI antes de iniciar.');
    return;
  }
  try {
    state.pipelines = await buildCaptureStream();
    state.active = true;
    state.captureStartedAt = Date.now();
    startCaptureTimer();
    state.pipelines.forEach(startSegmentRecorder);
    await window.escuta.setCaptureState(true);
    updateCaptureUI();
    animateAudio();
  } catch (error) {
    stopCapture();
    showError(error.message || 'Não foi possível acessar o áudio. Confira as permissões do sistema.');
  }
}

async function stopCapture() {
  state.active = false;
  state.pipelines.forEach(pipeline => {
    if (pipeline.recorder && pipeline.recorder.state !== 'inactive') {
      pipeline.recorder._containedSpeech = pipeline.speaking;
      pipeline.recorder._forceAnswer = Boolean(state.settings.answerOnStop);
      pipeline.recorder.stop();
    }
  });
  state.streams.forEach(stream => stream.getTracks().forEach(track => track.stop()));
  state.streams = [];
  if (state.audioContext) await state.audioContext.close().catch(() => {});
  cancelAnimationFrame(state.animation);
  clearInterval(state.timer);
  state.pipelines = []; state.audioContext = null;
  await window.escuta.setCaptureState(false);
  updateCaptureUI();
}

function startCaptureTimer() {
  const elapsed = $('#captureElapsed');
  elapsed.classList.remove('hidden');
  const update = () => {
    const total = Math.floor((Date.now() - state.captureStartedAt) / 1000);
    elapsed.textContent = `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  };
  update();
  clearInterval(state.timer);
  state.timer = setInterval(update, 1000);
}

function startSegmentRecorder(pipeline) {
  if (!state.active || !pipeline.stream) return;
  const mimeType = preferredMimeType();
  const recorder = new MediaRecorder(pipeline.stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 128000 });
  const chunks = [];
  pipeline.recorder = recorder;
  pipeline.segmentStarted = performance.now();
  pipeline.speaking = false;
  pipeline.silenceStarted = null;
  pipeline.voiceFrames = 0;

  recorder.addEventListener('dataavailable', event => {
    if (event.data.size) chunks.push(event.data);
  });
  recorder.addEventListener('stop', async () => {
    const containedSpeech = recorder._containedSpeech ?? pipeline.speaking;
    const forceAnswer = Boolean(recorder._forceAnswer);
    const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'audio/webm' });
    if (containedSpeech && blob.size >= 250) {
      const bytes = await blob.arrayBuffer();
      enqueueChunk(bytes, blob.type, pipeline.source, forceAnswer);
    }
    pipeline.rotating = false;
    if (state.active) startSegmentRecorder(pipeline);
  });
  recorder.start();
}

function rotateSegment(pipeline, forceAnswer = false) {
  if (!pipeline.recorder || pipeline.recorder.state !== 'recording' || pipeline.rotating) return;
  pipeline.rotating = true;
  pipeline.recorder._containedSpeech = pipeline.speaking;
  pipeline.recorder._forceAnswer = forceAnswer;
  pipeline.recorder.stop();
}

const chunkQueue = [];
async function enqueueChunk(bytes, mimeType, source, forceAnswer = false) {
  chunkQueue.push({ bytes, mimeType, source, forceAnswer });
  if (state.busy) return;
  state.busy = true;
  while (chunkQueue.length) {
    const chunk = chunkQueue.shift();
    try {
      state.currentSttRequest = crypto.randomUUID();
      $('#cancelSttButton').classList.remove('hidden');
      const text = await window.escuta.transcribe({ bytes: chunk.bytes, mimeType: chunk.mimeType, language: state.settings.language, requestId: state.currentSttRequest });
      if (text) await addTranscript(text, chunk.source, chunk.forceAnswer);
    } catch (error) { if (!/abort|interromp/i.test(error.message)) showError(error.message); }
    finally { state.currentSttRequest = null; $('#cancelSttButton').classList.add('hidden'); }
  }
  state.busy = false;
}

function isLikelyQuestion(text) {
  const normalized = text.trim().toLocaleLowerCase('pt-BR');
  if (normalized.includes('?')) return true;
  return /^(quem|qual|quais|quando|quanto|quantos|onde|como|por que|porque|o que|será que|você pode|vocês podem|pode|podemos|devo|devemos|what|who|when|where|why|how|can|could|would|should|do|does|did|is|are|will)\b/i.test(normalized);
}

async function addTranscript(text, source, forceAnswer = false) {
  const item = { id: crypto.randomUUID(), speaker: source === 'mic' ? 'Mic' : 'Áudio PC', source, text, at: new Date().toISOString() };
  state.history.push(item);
  await window.escuta.saveMemory(state.history);
  renderTranscript();
  if ($('#history').classList.contains('active-page')) renderHistory();
  const automaticMatch = state.settings.autoAnswer && (!state.settings.questionsOnly || isLikelyQuestion(text));
  if (forceAnswer || automaticMatch) {
    state.answerQueue.push(item);
    processAnswerQueue();
  }
}

async function processAnswerQueue() {
  if (state.answering || !state.answerQueue.length) return;
  state.answering = true;
  while (state.answerQueue.length) {
    const item = state.answerQueue.shift();
    $('#answer').className = 'answer-content answer-loading';
    $('#answer').textContent = state.answerQueue.length ? `Respondendo… (${state.answerQueue.length + 1} na fila)` : 'Respondendo…';
    try {
      state.currentAnswerRequest = crypto.randomUUID();
      state.streamingText = '';
      state.answerTarget = 'auto';
      $('#cancelAnswerButton').classList.remove('hidden');
      const answer = await window.escuta.answer({ transcript: item.text, history: state.history, focusText: `[${item.speaker}] ${item.text}`, requestId: state.currentAnswerRequest });
      item.answer = answer;
      await window.escuta.saveMemory(state.history);
      renderAssistant($('#answer'), answer || 'Sem resposta para este trecho.');
      $('#regenerateAnswer').classList.remove('hidden');
      if ($('#history').classList.contains('active-page')) renderHistory();
    } catch (error) {
      $('#answer').className = 'answer-content';
      $('#answer').textContent = /abort|interromp/i.test(error.message) ? 'Resposta interrompida.' : `Não consegui responder: ${error.message}`;
    } finally {
      $('#answer').classList.remove('streaming-output');
      state.currentAnswerRequest = null;
      $('#cancelAnswerButton').classList.add('hidden');
    }
  }
  state.answering = false;
}

function renderTranscript() {
  const root = $('#transcript');
  if (!state.history.length) {
    root.className = 'empty-state';
    root.innerHTML = '<div class="empty-icon">“</div><p>Seu texto aparecerá aqui</p><small>Inicie a captura para acompanhar o áudio em tempo quase real.</small>';
    return;
  }
  root.className = 'entries';
  root.innerHTML = state.history.map(item => `<div class="entry"><div class="entry-head"><span class="source-badge ${item.source === 'mic' ? 'source-mic' : 'source-pc'}">${escapeHtml(item.speaker)}</span><time>${new Date(item.at).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</time></div><p>${escapeHtml(item.text)}</p></div>`).join('');
  root.scrollTop = root.scrollHeight;
}

function renderHistory() {
  $('#historyList').innerHTML = state.history.length ? [...state.history].reverse().map(item => `<article class="history-item ${state.selectedHistory.has(item.id) ? 'selected' : ''}" data-history-id="${escapeHtml(item.id)}"><input class="history-check" type="checkbox" ${state.selectedHistory.has(item.id) ? 'checked' : ''} tabindex="-1"><div class="history-head"><span class="source-badge ${item.source === 'mic' ? 'source-mic' : 'source-pc'}">${escapeHtml(item.speaker)}</span><time>${new Date(item.at).toLocaleString()}</time></div><p>${escapeHtml(item.text)}</p>${item.answer ? `<div class="history-answer"><div><b>Resposta da IA</b><button class="inline-regenerate" data-regenerate-id="${escapeHtml(item.id)}">Regenerar</button></div><div class="rich-content">${markdownHtml(item.answer)}</div></div>` : ''}</article>`).join('') : '<div class="empty-state"><p>Nenhuma transcrição na memória.</p></div>';
  enhanceRichContent($('#historyList'));
  updateHistorySelection();
}

function updateHistorySelection() {
  const count = state.selectedHistory.size;
  $('#selectionCount').textContent = count ? `${count} fala${count === 1 ? '' : 's'} selecionada${count === 1 ? '' : 's'}` : 'Nenhuma fala selecionada';
  $('#answerSelection').disabled = count === 0;
  $('#selectAllHistory').textContent = count === state.history.length && count ? 'Desmarcar tudo' : 'Selecionar tudo';
}

async function answerSelectedHistory() {
  const selected = state.history.filter(item => state.selectedHistory.has(item.id));
  if (!selected.length) return;
  const focusText = selected.map(item => `[${item.speaker}] ${item.text}`).join('\n\n');
  const customPrompt = $('#selectionPrompt').value.trim();
  const panel = $('#historySelectionAnswer');
  panel.classList.remove('hidden');
  panel.classList.add('loading');
  panel.querySelector('.selection-answer-content').textContent = 'Pensando com toda a memória da conversa…';
  $('#answerSelection').disabled = true;
  try {
    state.currentAnswerRequest = crypto.randomUUID();
    state.streamingText = '';
    state.answerTarget = 'selection';
    $('#cancelAnswerButton').classList.remove('hidden');
    const answer = await window.escuta.answer({ transcript: selected.at(-1).text, history: state.history, focusText, customPrompt, requestId: state.currentAnswerRequest });
    selected.at(-1).answer = answer;
    await window.escuta.saveMemory(state.history);
    panel.classList.remove('loading');
    renderAssistant(panel.querySelector('.selection-answer-content'), answer);
    renderAssistant($('#answer'), answer);
    renderHistory();
  } catch (error) {
    panel.classList.remove('loading');
    panel.querySelector('.selection-answer-content').textContent = /abort|interromp/i.test(error.message) ? 'Resposta interrompida.' : `Não consegui responder: ${error.message}`;
  } finally {
    panel.querySelector('.selection-answer-content').classList.remove('streaming-output');
    state.currentAnswerRequest = null;
    $('#cancelAnswerButton').classList.add('hidden');
    $('#answerSelection').disabled = false;
  }
}

function escapeHtml(value) { const div = document.createElement('div'); div.textContent = value; return div.innerHTML; }

function updateCaptureUI() {
  $('#captureButton').classList.toggle('active', state.active);
  $('#captureButton').innerHTML = state.active ? '<span>■</span><span>Parar captura</span>' : '<span class="mic">●</span><span>Iniciar captura</span>';
  $('#statusPill').classList.toggle('live', state.active);
  $('#statusPill span').textContent = state.active ? 'Ouvindo agora' : 'Pausado';
  $('.capture-card').classList.toggle('listening', state.active);
  $('#captureElapsed').classList.toggle('hidden', !state.active);
  $$('.mode').forEach(button => button.disabled = state.active);
}

function navigate(page) {
  $$('.nav-item').forEach(item => item.classList.toggle('active', item.dataset.page === page));
  $$('.page').forEach(item => item.classList.toggle('active-page', item.id === page));
  if (page === 'history') renderHistory();
}

async function loadSettings() {
  state.settings = await window.escuta.getSettings();
  $('#language').value = state.settings.language;
  $('#sttQuality').value = state.settings.sttQuality || 'high';
  $('#technicalVocabulary').value = state.settings.technicalVocabulary || '';
  $('#pauseDuration').value = String(state.settings.pauseDuration || 900);
  $('#shortcut').value = state.settings.shortcut;
  $('#responseShortcut').value = state.settings.responseShortcut || 'CommandOrControl+Shift+Enter';
  $('#autoAnswer').checked = state.settings.autoAnswer;
  $('#questionsOnly').checked = Boolean(state.settings.questionsOnly);
  $('#answerOnStop').checked = state.settings.answerOnStop !== false;
  $('#minimizeToTray').checked = state.settings.minimizeToTray !== false;
  $('#answerProvider').value = state.settings.answerProvider || 'openai';
  $('#responseQuality').value = state.settings.responseQuality || 'balanced';
  $('#ollamaUrl').value = state.settings.ollamaUrl || 'http://127.0.0.1:11434';
  await loadOllamaModels(state.settings.ollamaModel || 'llama3.2');
  $('#launchAtLogin').checked = state.settings.launchAtLogin;
  $('#systemPrompt').value = state.settings.systemPrompt;
  $('#keyStatus').textContent = state.settings.hasApiKey ? '— configurada' : '— necessária';
  $('#captureHint').innerHTML = `ou use <kbd>${escapeHtml(state.settings.shortcut.replaceAll('+', '</kbd> + <kbd>'))}</kbd>`;
  $('#aiState').textContent = state.settings.autoAnswer ? (state.settings.answerProvider === 'ollama' ? `Ollama · ${state.settings.ollamaModel}` : 'OpenAI') : 'Desativada';
  toggleProviderSettings();
}

function toggleProviderSettings() {
  const isOllama = $('#answerProvider').value === 'ollama';
  const isCodex = $('#answerProvider').value === 'codex';
  $('#ollamaSettings').classList.toggle('hidden', !isOllama);
  $('#ollamaHelp').classList.toggle('hidden', !isOllama);
  $('#codexSettings').classList.toggle('hidden', !isCodex);
  if (isCodex) refreshCodexStatus();
}

async function refreshCodexStatus() {
  const status = await window.escuta.getCodexStatus();
  $('#codexStatus').textContent = !status.installed ? 'Codex CLI não instalado' : status.loggedIn ? 'Conectado com ChatGPT' : 'Não conectado';
  $('#codexLogin').textContent = status.loggedIn ? 'Reconectar' : 'Conectar conta';
}

function formatModelSize(bytes) {
  if (!bytes) return '';
  return ` · ${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

async function loadOllamaModels(preferredModel = $('#ollamaModel').value) {
  const select = $('#ollamaModel');
  const button = $('#refreshModels');
  const status = $('#modelStatus');
  button.disabled = true;
  status.textContent = 'Consultando modelos disponíveis…';
  const result = await window.escuta.listOllamaModels($('#ollamaUrl').value.trim());
  button.disabled = false;
  if (!result.ok) {
    select.innerHTML = `<option value="${escapeHtml(preferredModel)}">${escapeHtml(preferredModel)} (não verificado)</option>`;
    status.textContent = result.error;
    return;
  }
  if (!result.models.length) {
    select.innerHTML = '<option value="">Nenhum modelo encontrado</option>';
    status.innerHTML = 'Nenhum modelo instalado. Execute <code>ollama pull llama3.2</code>.';
    return;
  }
  select.innerHTML = result.models.map(model => `<option value="${escapeHtml(model.name)}">${escapeHtml(model.name)}${formatModelSize(model.size)}</option>`).join('');
  select.value = result.models.some(model => model.name === preferredModel) ? preferredModel : result.models[0].name;
  status.textContent = `${result.models.length} modelo${result.models.length === 1 ? '' : 's'} disponível${result.models.length === 1 ? '' : 'is'}.`;
}

$$('.nav-item').forEach(button => button.addEventListener('click', () => navigate(button.dataset.page)));
$$('.settings-tab').forEach(button => button.addEventListener('click', () => {
  $$('.settings-tab').forEach(tab => tab.classList.toggle('active', tab === button));
  $$('.settings-pane').forEach(pane => pane.classList.toggle('active', pane.dataset.settingsPane === button.dataset.settingsTab));
}));
$$('.mode').forEach(button => button.addEventListener('click', () => { state.mode = button.dataset.mode; $$('.mode').forEach(item => item.classList.toggle('selected', item === button)); }));
$('#captureButton').addEventListener('click', () => state.active ? stopCapture() : startCapture());
$('#clearButton').addEventListener('click', async () => { state.history = []; state.selectedHistory.clear(); await window.escuta.clearMemory(); renderTranscript(); renderHistory(); $('#answer').className = 'empty-state'; $('#answer').innerHTML = '<div class="empty-icon spark">✦</div><p>Memória apagada</p><small>A próxima fala iniciará um novo contexto.</small>'; });
$('#historyList').addEventListener('click', event => {
  if (event.target.closest('a, .copy-code')) return;
  const regenerate = event.target.closest('[data-regenerate-id]');
  if (regenerate) {
    event.stopPropagation();
    const target = state.history.find(entry => entry.id === regenerate.dataset.regenerateId);
    if (target && !state.answering) { delete target.answer; state.answerQueue.unshift(target); processAnswerQueue(); renderHistory(); }
    return;
  }
  const item = event.target.closest('[data-history-id]');
  if (!item) return;
  const id = item.dataset.historyId;
  state.selectedHistory.has(id) ? state.selectedHistory.delete(id) : state.selectedHistory.add(id);
  item.classList.toggle('selected', state.selectedHistory.has(id));
  item.querySelector('.history-check').checked = state.selectedHistory.has(id);
  updateHistorySelection();
});
$('#selectAllHistory').addEventListener('click', () => {
  if (state.selectedHistory.size === state.history.length) state.selectedHistory.clear();
  else state.history.forEach(item => state.selectedHistory.add(item.id));
  renderHistory();
});
$('#answerSelection').addEventListener('click', answerSelectedHistory);
$('#cancelSttButton').addEventListener('click', () => state.currentSttRequest && window.escuta.cancelRequest(state.currentSttRequest));
$('#cancelAnswerButton').addEventListener('click', () => state.currentAnswerRequest && window.escuta.cancelRequest(state.currentAnswerRequest));
$('#regenerateAnswer').addEventListener('click', () => {
  const item = [...state.history].reverse().find(entry => entry.answer);
  if (!item || state.answering) return;
  delete item.answer;
  state.answerQueue.unshift(item);
  processAnswerQueue();
});
$$('.prompt-presets button').forEach(button => button.addEventListener('click', () => {
  $('#selectionPrompt').value = button.dataset.prompt;
  $('#selectionPrompt').focus();
}));
$('#answerProvider').addEventListener('change', toggleProviderSettings);
$('#refreshModels').addEventListener('click', () => loadOllamaModels());
$('#ollamaUrl').addEventListener('change', () => loadOllamaModels());
$('#codexLogin').addEventListener('click', async () => {
  const output = $('#codexLoginOutput');
  output.textContent = 'Iniciando login por dispositivo…\n';
  output.classList.remove('hidden');
  const result = await window.escuta.loginCodex();
  if (!result.ok) output.textContent += result.error;
});
window.escuta.onCodexLoginOutput(text => {
  const output = $('#codexLoginOutput');
  output.classList.remove('hidden');
  output.textContent += text;
  output.scrollTop = output.scrollHeight;
  if (/Login concluído/.test(text)) refreshCodexStatus();
});
window.escuta.onAnswerDelta(({ requestId, delta }) => {
  if (requestId !== state.currentAnswerRequest) return;
  state.streamingText += delta;
  const target = state.answerTarget === 'selection'
    ? $('#historySelectionAnswer .selection-answer-content')
    : $('#answer');
  target.classList.add('streaming-output');
  target.textContent = state.streamingText;
  target.scrollTop = target.scrollHeight;
});
$('#settingsForm').addEventListener('submit', async event => {
  event.preventDefault();
  const result = await window.escuta.saveSettings({ apiKey: $('#apiKey').value, language: $('#language').value, sttQuality: $('#sttQuality').value, technicalVocabulary: $('#technicalVocabulary').value.trim(), pauseDuration: Number($('#pauseDuration').value), shortcut: $('#shortcut').value, responseShortcut: $('#responseShortcut').value, answerProvider: $('#answerProvider').value, responseQuality: $('#responseQuality').value, ollamaUrl: $('#ollamaUrl').value.trim(), ollamaModel: $('#ollamaModel').value.trim(), autoAnswer: $('#autoAnswer').checked, questionsOnly: $('#questionsOnly').checked, answerOnStop: $('#answerOnStop').checked, minimizeToTray: $('#minimizeToTray').checked, launchAtLogin: $('#launchAtLogin').checked, systemPrompt: $('#systemPrompt').value });
  $('#apiKey').value = '';
  $('#saveMessage').textContent = result.ok === false ? result.error : result.responseShortcutOk === false ? 'Ajustes salvos, mas o atalho de resposta já está em uso.' : 'Ajustes salvos.';
  await loadSettings();
});
window.escuta.onCaptureCommand(command => {
  if (command === 'answer-now') {
    if (state.active) state.pipelines.forEach(pipeline => rotateSegment(pipeline, true));
    else {
      const last = state.history.at(-1);
      if (last && !state.answering) { state.answerQueue.push(last); processAnswerQueue(); }
    }
    return;
  }
  command === 'start' ? startCapture() : stopCapture();
});
async function initialize() {
  renderBars();
  state.history = await window.escuta.getMemory();
  let migrated = false;
  state.history.forEach(item => { if (!item.id) { item.id = crypto.randomUUID(); migrated = true; } });
  if (migrated) await window.escuta.saveMemory(state.history);
  renderTranscript();
  renderHistory();
  const lastAnswer = [...state.history].reverse().find(item => item.answer)?.answer;
  if (lastAnswer) {
    renderAssistant($('#answer'), lastAnswer);
  }
  await loadSettings();
}

initialize();
