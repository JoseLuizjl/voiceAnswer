const state = { active: false, mode: 'all', pipelines: [], streams: [], audioContext: null, animation: null, visualizerBars: [], audioBarData: new Uint8Array(64), lastAudioFrame: 0, history: [], selectedHistory: new Set(), settings: null, busy: false, answerQueue: [], answering: false, currentSttRequest: null, currentAnswerRequest: null };
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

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
      pipeline.recorder.stop();
    }
  });
  state.streams.forEach(stream => stream.getTracks().forEach(track => track.stop()));
  state.streams = [];
  if (state.audioContext) await state.audioContext.close().catch(() => {});
  cancelAnimationFrame(state.animation);
  state.pipelines = []; state.audioContext = null;
  await window.escuta.setCaptureState(false);
  updateCaptureUI();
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
    const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'audio/webm' });
    if (containedSpeech && blob.size >= 250) {
      const bytes = await blob.arrayBuffer();
      enqueueChunk(bytes, blob.type, pipeline.source);
    }
    pipeline.rotating = false;
    if (state.active) startSegmentRecorder(pipeline);
  });
  recorder.start();
}

function rotateSegment(pipeline) {
  if (!pipeline.recorder || pipeline.recorder.state !== 'recording' || pipeline.rotating) return;
  pipeline.rotating = true;
  pipeline.recorder._containedSpeech = pipeline.speaking;
  pipeline.recorder.stop();
}

const chunkQueue = [];
async function enqueueChunk(bytes, mimeType, source) {
  chunkQueue.push({ bytes, mimeType, source });
  if (state.busy) return;
  state.busy = true;
  while (chunkQueue.length) {
    const chunk = chunkQueue.shift();
    try {
      state.currentSttRequest = crypto.randomUUID();
      $('#cancelSttButton').classList.remove('hidden');
      const text = await window.escuta.transcribe({ bytes: chunk.bytes, mimeType: chunk.mimeType, language: state.settings.language, requestId: state.currentSttRequest });
      if (text) await addTranscript(text, chunk.source);
    } catch (error) { if (!/abort|interromp/i.test(error.message)) showError(error.message); }
    finally { state.currentSttRequest = null; $('#cancelSttButton').classList.add('hidden'); }
  }
  state.busy = false;
}

async function addTranscript(text, source) {
  const item = { id: crypto.randomUUID(), speaker: source === 'mic' ? 'Mic' : 'Áudio PC', source, text, at: new Date().toISOString() };
  state.history.push(item);
  await window.escuta.saveMemory(state.history);
  renderTranscript();
  if ($('#history').classList.contains('active-page')) renderHistory();
  if (state.settings.autoAnswer) {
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
      $('#cancelAnswerButton').classList.remove('hidden');
      const answer = await window.escuta.answer({ transcript: item.text, history: state.history, focusText: `[${item.speaker}] ${item.text}`, requestId: state.currentAnswerRequest });
      item.answer = answer;
      await window.escuta.saveMemory(state.history);
      $('#answer').className = 'answer-content';
      $('#answer').textContent = answer || 'Sem resposta para este trecho.';
      $('#regenerateAnswer').classList.remove('hidden');
      if ($('#history').classList.contains('active-page')) renderHistory();
    } catch (error) {
      $('#answer').className = 'answer-content';
      $('#answer').textContent = /abort|interromp/i.test(error.message) ? 'Resposta interrompida.' : `Não consegui responder: ${error.message}`;
    } finally {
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
  $('#historyList').innerHTML = state.history.length ? [...state.history].reverse().map(item => `<article class="history-item ${state.selectedHistory.has(item.id) ? 'selected' : ''}" data-history-id="${escapeHtml(item.id)}"><input class="history-check" type="checkbox" ${state.selectedHistory.has(item.id) ? 'checked' : ''} tabindex="-1"><div class="history-head"><span class="source-badge ${item.source === 'mic' ? 'source-mic' : 'source-pc'}">${escapeHtml(item.speaker)}</span><time>${new Date(item.at).toLocaleString()}</time></div><p>${escapeHtml(item.text)}</p>${item.answer ? `<div class="history-answer"><div><b>Resposta da IA</b><button class="inline-regenerate" data-regenerate-id="${escapeHtml(item.id)}">Regenerar</button></div>${escapeHtml(item.answer)}</div>` : ''}</article>`).join('') : '<div class="empty-state"><p>Nenhuma transcrição na memória.</p></div>';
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
  panel.querySelector('p').textContent = 'Pensando com toda a memória da conversa…';
  $('#answerSelection').disabled = true;
  try {
    state.currentAnswerRequest = crypto.randomUUID();
    $('#cancelAnswerButton').classList.remove('hidden');
    const answer = await window.escuta.answer({ transcript: selected.at(-1).text, history: state.history, focusText, customPrompt, requestId: state.currentAnswerRequest });
    selected.at(-1).answer = answer;
    await window.escuta.saveMemory(state.history);
    panel.classList.remove('loading');
    panel.querySelector('p').textContent = answer;
    $('#answer').className = 'answer-content';
    $('#answer').textContent = answer;
    renderHistory();
  } catch (error) {
    panel.classList.remove('loading');
    panel.querySelector('p').textContent = /abort|interromp/i.test(error.message) ? 'Resposta interrompida.' : `Não consegui responder: ${error.message}`;
  } finally {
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
  $('#autoAnswer').checked = state.settings.autoAnswer;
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
$$('.mode').forEach(button => button.addEventListener('click', () => { state.mode = button.dataset.mode; $$('.mode').forEach(item => item.classList.toggle('selected', item === button)); }));
$('#captureButton').addEventListener('click', () => state.active ? stopCapture() : startCapture());
$('#clearButton').addEventListener('click', async () => { state.history = []; state.selectedHistory.clear(); await window.escuta.clearMemory(); renderTranscript(); renderHistory(); $('#answer').className = 'empty-state'; $('#answer').innerHTML = '<div class="empty-icon spark">✦</div><p>Memória apagada</p><small>A próxima fala iniciará um novo contexto.</small>'; });
$('#historyList').addEventListener('click', event => {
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
$('#settingsForm').addEventListener('submit', async event => {
  event.preventDefault();
  const result = await window.escuta.saveSettings({ apiKey: $('#apiKey').value, language: $('#language').value, sttQuality: $('#sttQuality').value, technicalVocabulary: $('#technicalVocabulary').value.trim(), pauseDuration: Number($('#pauseDuration').value), shortcut: $('#shortcut').value, answerProvider: $('#answerProvider').value, responseQuality: $('#responseQuality').value, ollamaUrl: $('#ollamaUrl').value.trim(), ollamaModel: $('#ollamaModel').value.trim(), autoAnswer: $('#autoAnswer').checked, launchAtLogin: $('#launchAtLogin').checked, systemPrompt: $('#systemPrompt').value });
  $('#apiKey').value = '';
  $('#saveMessage').textContent = result.ok === false ? result.error : 'Ajustes salvos.';
  await loadSettings();
});
window.escuta.onCaptureCommand(command => command === 'start' ? startCapture() : stopCapture());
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
    $('#answer').className = 'answer-content';
    $('#answer').textContent = lastAnswer;
  }
  await loadSettings();
}

initialize();
