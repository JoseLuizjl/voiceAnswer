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
      button.textContent = 'Copy';
      button.addEventListener('click', async event => {
        event.stopPropagation();
        await navigator.clipboard.writeText(code.textContent);
        button.textContent = 'Copied';
        setTimeout(() => { button.textContent = 'Copy'; }, 1400);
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

  if (!pipeline.speaking) pipeline.noiseFloor = pipeline.noiseFloor * .98 + Math.min(rms, .03) * .02;

  const threshold = Math.min(.03, Math.max(.0018, pipeline.noiseFloor * 1.45));
  const voiceDetected = rms > threshold;

  if (voiceDetected) {
    pipeline.voiceFrames += 1;
    if (pipeline.voiceFrames >= 1) { pipeline.speaking = true; pipeline.hasSpeech = true; }
    pipeline.silenceStarted = null;
  } else if (pipeline.speaking) {
    pipeline.voiceFrames = 0;
    if (!pipeline.silenceStarted) pipeline.silenceStarted = now;
    const pause = Math.max(500, Number(state.settings?.pauseDuration || 900));
    if (now - pipeline.silenceStarted >= pause && now - pipeline.segmentStarted >= 700) rotateSegment(pipeline);
  } else {
    pipeline.voiceFrames = 0;
  }

  if (pipeline.hasSpeech && now - pipeline.segmentStarted >= 7000) rotateSegment(pipeline);

  if (!pipeline.speaking && now - pipeline.segmentStarted >= 10000) rotateSegment(pipeline);
}

async function systemStream() {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  stream.getVideoTracks().forEach(track => track.stop());
  if (!stream.getAudioTracks().length) throw new Error('No system audio detected. Enable PipeWire on Linux or select a screen with audio on Windows.');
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
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.2;
    state.audioContext.createMediaStreamSource(item.stream).connect(analyser);
    return { ...item, analyser, frequencyData: new Uint8Array(analyser.frequencyBinCount), timeData: new Uint8Array(analyser.fftSize), recorder: null, speaking: false, hasSpeech: false, silenceStarted: null, segmentStarted: 0, rotating: false, noiseFloor: .004, voiceFrames: 0 };
  });
}

function preferredMimeType() {
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type)) || '';
}

async function startCapture() {
  if (state.active) return;
  showError();
  if (state.settings?.sttProvider === 'openai' && !state.settings?.hasApiKey) {
    showError('Add an OpenAI key in Settings before recording.');
    return;
  }
  try {
    state.pipelines = await buildCaptureStream();
    state.active = true;
    state.captureStartedAt = Date.now();
    startCaptureTimer();
    state.pipelines.forEach(startSegmentRecorder);
    await window.voiceAnswer.setCaptureState(true);
    updateCaptureUI();
    animateAudio();
  } catch (error) {
    stopCapture();
    showError(error.message || 'Cannot access audio. Check system permissions.');
  }
}

async function stopCapture() {
  state.active = false;
  state.pipelines.forEach(pipeline => {
    if (pipeline.recorder && pipeline.recorder.state !== 'inactive') {
      pipeline.recorder._containedSpeech = pipeline.hasSpeech;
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
  await window.voiceAnswer.setCaptureState(false);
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
  pipeline.hasSpeech = false;
  pipeline.silenceStarted = null;
  pipeline.voiceFrames = 0;

  recorder.addEventListener('dataavailable', event => {
    if (event.data.size) chunks.push(event.data);
  });
  recorder.addEventListener('stop', async () => {
    const containedSpeech = recorder._containedSpeech ?? pipeline.hasSpeech;
    const forceAnswer = Boolean(recorder._forceAnswer);
    const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'audio/webm' });

    if ((containedSpeech || forceAnswer) && blob.size >= 250) {
      try {
        const localStt = state.settings?.sttProvider === 'local';
        const bytes = localStt ? await blobToWhisperWav(blob) : await blob.arrayBuffer();
        enqueueChunk(bytes, localStt ? 'audio/wav' : blob.type, pipeline.source, forceAnswer);
      } catch (error) { showError('Could not prepare audio for local transcription.'); }
    }
    pipeline.rotating = false;
    if (state.active) startSegmentRecorder(pipeline);
  });
  recorder.start();
}

function rotateSegment(pipeline, forceAnswer = false) {
  if (!pipeline.recorder || pipeline.recorder.state !== 'recording' || pipeline.rotating) return;
  pipeline.rotating = true;
  pipeline.recorder._containedSpeech = pipeline.hasSpeech;
  pipeline.recorder._forceAnswer = forceAnswer;
  pipeline.recorder.stop();
}

const chunkQueue = [];

function wavBytes(audioBuffer) {
  const samples = audioBuffer.getChannelData(0);
  const bytes = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(bytes);
  const write = (offset, text) => [...text].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  write(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); write(8, 'WAVE'); write(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, audioBuffer.sampleRate, true); view.setUint32(28, audioBuffer.sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); write(36, 'data'); view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, index) => view.setInt16(44 + index * 2, Math.max(-1, Math.min(1, sample)) * 0x7fff, true));
  return bytes;
}

async function blobToWhisperWav(blob) {
  const decodeContext = new AudioContext();
  try {
    const decoded = await decodeContext.decodeAudioData(await blob.arrayBuffer());
    const sampleRate = 16000;
    const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * sampleRate), sampleRate);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start();
    return wavBytes(await offline.startRendering());
  } finally { await decodeContext.close(); }
}

async function enqueueChunk(bytes, mimeType, source, forceAnswer = false) {
  const chunk = { bytes, mimeType, source, forceAnswer };

  forceAnswer ? chunkQueue.unshift(chunk) : chunkQueue.push(chunk);
  if (state.busy) return;
  state.busy = true;
  while (chunkQueue.length) {
    const chunk = chunkQueue.shift();
    try {
      state.currentSttRequest = crypto.randomUUID();
      $('#cancelSttButton').classList.remove('hidden');
      const text = await window.voiceAnswer.transcribe({ bytes: chunk.bytes, mimeType: chunk.mimeType, language: state.settings.language, requestId: state.currentSttRequest });
      if (text) await addTranscript(text, chunk.source, chunk.forceAnswer);
    } catch (error) { if (!/abort|stopped|cancel/i.test(error.message)) showError(error.message); }
    finally { state.currentSttRequest = null; $('#cancelSttButton').classList.add('hidden'); }
  }
  state.busy = false;
}


async function addTranscript(text, source, forceAnswer = false) {
  const item = { id: crypto.randomUUID(), speaker: source === 'mic' ? 'Mic' : 'System', source, text, at: new Date().toISOString() };
  state.history.push(item);
  await window.voiceAnswer.saveMemory(state.history);
  renderTranscript();
  if ($('#history').classList.contains('active-page')) renderHistory();
  const automaticMatch = Boolean(state.settings?.autoAnswer)
    && (!state.settings?.questionsOnly || isLikelyQuestion(text));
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
    $('#answer').textContent = state.answerQueue.length ? `Answering… (${state.answerQueue.length + 1} queued)` : 'Answering…';
    try {
      state.currentAnswerRequest = crypto.randomUUID();
      state.streamingText = '';
      state.answerTarget = 'auto';
      $('#cancelAnswerButton').classList.remove('hidden');
      const answer = await window.voiceAnswer.answer({ transcript: item.text, history: state.history, focusText: `[${item.speaker}] ${item.text}`, requestId: state.currentAnswerRequest });
      item.answer = answer;
      await window.voiceAnswer.saveMemory(state.history);
      renderAssistant($('#answer'), answer || 'No answer for this passage.');
      $('#regenerateAnswer').classList.remove('hidden');
      if ($('#history').classList.contains('active-page')) renderHistory();
    } catch (error) {
      $('#answer').className = 'answer-content';
      $('#answer').textContent = /abort|stopped|cancel/i.test(error.message) ? 'Answer stopped.' : `Could not answer. ${error.message}`;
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
    root.innerHTML = '<div class="empty-icon">“</div><p>Waiting for audio</p><small>Start recording to see your transcript.</small>';
    return;
  }
  root.className = 'entries';
  root.innerHTML = state.history.map(item => `<div class="entry"><div class="entry-head"><span class="source-badge ${item.source === 'mic' ? 'source-mic' : 'source-pc'}">${escapeHtml(item.speaker)}</span><time>${new Date(item.at).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</time></div><p>${escapeHtml(item.text)}</p></div>`).join('');
  root.scrollTop = root.scrollHeight;
}

function renderHistory() {
  $('#historyList').innerHTML = state.history.length ? [...state.history].reverse().map(item => `<article class="history-item ${state.selectedHistory.has(item.id) ? 'selected' : ''}" data-history-id="${escapeHtml(item.id)}"><input class="history-check" type="checkbox" ${state.selectedHistory.has(item.id) ? 'checked' : ''} aria-label="Select passage from ${escapeHtml(new Date(item.at).toLocaleString())}"><div class="history-head"><span class="source-badge ${item.source === 'mic' ? 'source-mic' : 'source-pc'}">${escapeHtml(item.speaker)}</span><time>${new Date(item.at).toLocaleString()}</time></div><p>${escapeHtml(item.text)}</p>${item.answer ? `<div class="history-answer"><div><b>Answer</b><button class="inline-regenerate" data-regenerate-id="${escapeHtml(item.id)}">Regenerate</button></div><div class="rich-content">${markdownHtml(item.answer)}</div></div>` : ''}</article>`).join('') : '<div class="empty-state"><p>No saved transcripts.</p></div>';
  enhanceRichContent($('#historyList'));
  updateHistorySelection();
}

function updateHistorySelection() {
  const count = state.selectedHistory.size;
  $('#selectionCount').textContent = count ? `${count} passage${count === 1 ? '' : 's'} selected` : 'No passages selected';
  $('#answerSelection').disabled = count === 0;
  $('#selectAllHistory').textContent = count === state.history.length && count ? 'Deselect all' : 'Select all';
}

async function answerSelectedHistory() {
  const selected = state.history.filter(item => state.selectedHistory.has(item.id));
  if (!selected.length) return;
  const focusText = selected.map(item => `[${item.speaker}] ${item.text}`).join('\n\n');
  const customPrompt = $('#selectionPrompt').value.trim();
  const panel = $('#historySelectionAnswer');
  panel.classList.remove('hidden');
  panel.classList.add('loading');
  panel.querySelector('.selection-answer-content').textContent = 'Reading conversation history…';
  $('#answerSelection').disabled = true;
  try {
    state.currentAnswerRequest = crypto.randomUUID();
    state.streamingText = '';
    state.answerTarget = 'selection';
    $('#cancelAnswerButton').classList.remove('hidden');
    const answer = await window.voiceAnswer.answer({ transcript: selected.at(-1).text, history: state.history, focusText, customPrompt, requestId: state.currentAnswerRequest });
    selected.at(-1).answer = answer;
    await window.voiceAnswer.saveMemory(state.history);
    panel.classList.remove('loading');
    renderAssistant(panel.querySelector('.selection-answer-content'), answer);
    renderAssistant($('#answer'), answer);
    renderHistory();
  } catch (error) {
    panel.classList.remove('loading');
    panel.querySelector('.selection-answer-content').textContent = /abort|stopped|cancel/i.test(error.message) ? 'Answer stopped.' : `Could not answer. ${error.message}`;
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
  $('#captureButton').innerHTML = state.active ? '<span>■</span><span>Stop recording</span>' : '<span class="mic">●</span><span>Start recording</span>';
  $('#statusPill').classList.toggle('live', state.active);
  $('#statusPill span').textContent = state.active ? 'Listening' : 'Paused';
  $('.capture-card').classList.toggle('listening', state.active);
  $('#captureElapsed').classList.toggle('hidden', !state.active);
  $$('.mode').forEach(button => button.disabled = state.active);
}

function navigate(page) {
  $$('.nav-item').forEach(item => item.classList.toggle('active', item.dataset.page === page));
  $$('.page').forEach(item => item.classList.toggle('active-page', item.id === page));
  if (page === 'history') renderHistory();
}

const shortcutButtons = ['shortcut', 'responseShortcut'];
let recordingShortcutId = null;


function renderShortcutButton(id) {
  const button = $(`#${id}`);
  const value = button.dataset.accelerator || '';
  button.querySelector('.shortcut-value').innerHTML = shortcutParts(value).map(part => `<kbd>${escapeHtml(part)}</kbd>`).join(' + ');
  button.classList.toggle('recording', recordingShortcutId === id);
  button.querySelector('.shortcut-action').textContent = recordingShortcutId === id ? 'Press keys…' : 'Change shortcut';
}

function acceleratorFromEvent(event) {
  const modifiers = [];
  if (event.ctrlKey || event.metaKey) modifiers.push('CommandOrControl');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) return '';
  const keyMap = { ' ': 'Space', Spacebar: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', ',': 'Comma', '.': 'Period', '/': 'Slash', ';': 'Semicolon', '=': 'Plus', '-': 'Minus' };
  let key = keyMap[event.key] || event.key;
  if (/^[a-z]$/i.test(key)) key = key.toUpperCase();
  if (!/^(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Space|Enter|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|Comma|Period|Slash|Semicolon|Plus|Minus)$/.test(key)) return '';
  return [...modifiers, key].join('+');
}

function beginShortcutRecording(id) {
  recordingShortcutId = id;
  shortcutButtons.forEach(renderShortcutButton);
  $(`#${id}`).focus();
}

shortcutButtons.forEach(id => {
  const button = $(`#${id}`);
  button.addEventListener('click', () => beginShortcutRecording(id));
  button.addEventListener('keydown', event => {
    if (recordingShortcutId !== id) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') {
      recordingShortcutId = null;
      shortcutButtons.forEach(renderShortcutButton);
      return;
    }
    const accelerator = acceleratorFromEvent(event);
    if (!accelerator) return;
    button.dataset.accelerator = accelerator;
    recordingShortcutId = null;
    shortcutButtons.forEach(renderShortcutButton);
  });
});

async function loadSettings() {
  state.settings = await window.voiceAnswer.getSettings();
  $('#language').value = state.settings.language;
  $('#sttProvider').value = state.settings.sttProvider || 'local';
  $('#localWhisperModel').value = state.settings.localWhisperModel || 'tiny';
  $('#sttQuality').value = state.settings.sttQuality || 'high';
  $('#technicalVocabulary').value = state.settings.technicalVocabulary || '';
  $('#pauseDuration').value = String(state.settings.pauseDuration || 900);
  $('#shortcut').dataset.accelerator = state.settings.shortcut;
  $('#responseShortcut').dataset.accelerator = state.settings.responseShortcut || 'CommandOrControl+Shift+Enter';
  shortcutButtons.forEach(renderShortcutButton);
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
  $('#keyStatus').textContent = state.settings.hasApiKey ? '— saved' : '— required';
  $('#captureHint').innerHTML = `or press <kbd>${shortcutParts(state.settings.shortcut).map(escapeHtml).join('</kbd> + <kbd>')}</kbd>`;
  $('#aiState').textContent = state.settings.autoAnswer ? (state.settings.answerProvider === 'ollama' ? `Ollama · ${state.settings.ollamaModel}` : 'OpenAI') : 'Off';
  toggleSttSettings();
  toggleProviderSettings();
}

function toggleSttSettings() {
  const isLocal = $('#sttProvider').value === 'local';
  $('#localSttSettings').classList.toggle('hidden', !isLocal);
  $('#openAiSttSettings').classList.toggle('hidden', isLocal);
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
  const status = await window.voiceAnswer.getCodexStatus();
  $('#codexStatus').textContent = status.loggedIn ? (status.expiring ? 'Connected · session renews on next use' : 'Connected to ChatGPT') : 'Disconnected';
  $('#codexLogin').textContent = status.loggedIn ? 'Reconnect' : 'Connect account';
}

function formatModelSize(bytes) {
  if (!bytes) return '';
  return ` · ${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function isOllamaCloudModel(modelName) {
  return /:cloud$/i.test(String(modelName || '').trim());
}

async function loadOllamaModels(preferredModel = $('#ollamaModel').value) {
  const select = $('#ollamaModel');
  const button = $('#refreshModels');
  const status = $('#modelStatus');
  button.disabled = true;
  status.textContent = 'Checking available models…';
  const result = await window.voiceAnswer.listOllamaModels($('#ollamaUrl').value.trim());
  button.disabled = false;
  if (!result.ok) {
    select.innerHTML = `<option value="${escapeHtml(preferredModel)}">${escapeHtml(preferredModel)} (unverified)</option>`;
    status.textContent = result.error;
    return;
  }
  const localModels = result.models.filter(model => !isOllamaCloudModel(model.name));
  if (!localModels.length) {
    select.innerHTML = '<option value="">No models found</option>';
    status.innerHTML = 'Run <code>ollama pull qwen3.5:0.8b</code> to install a local model or sign in to Ollama Cloud.';
    return;
  }
  select.innerHTML = localModels.map(model => `<option value="${escapeHtml(model.name)}">${escapeHtml(model.name)}${formatModelSize(model.size)}</option>`).join('');
  select.value = localModels.some(model => model.name === preferredModel) ? preferredModel : localModels[0].name;
  const cloudCount = result.models.length - localModels.length;
  status.textContent = `Local models: ${localModels.length} · Hidden cloud models: ${cloudCount}`;
}

$$('.nav-item').forEach(button => button.addEventListener('click', () => navigate(button.dataset.page)));
$$('.settings-tab').forEach(button => button.addEventListener('click', () => {
  $$('.settings-tab').forEach(tab => tab.classList.toggle('active', tab === button));
  $$('.settings-pane').forEach(pane => pane.classList.toggle('active', pane.dataset.settingsPane === button.dataset.settingsTab));
}));
$$('.mode').forEach(button => button.addEventListener('click', () => { state.mode = button.dataset.mode; $$('.mode').forEach(item => { item.classList.toggle('selected', item === button); item.setAttribute('aria-pressed', String(item === button)); }); }));
$('#captureButton').addEventListener('click', () => state.active ? stopCapture() : startCapture());
$('#clearButton').addEventListener('click', async () => {
  if (!state.history.length || !window.confirm('Delete all saved transcripts and answers? This cannot be undone.')) return;
  await window.voiceAnswer.clearMemory();
  state.history = [];
  state.selectedHistory.clear();
  $('#historySelectionAnswer').classList.add('hidden');
  renderTranscript();
  renderHistory();
  $('#answer').className = 'empty-state';
  $('#answer').innerHTML = '<div class="empty-icon spark">✦</div><p>History cleared</p><small>Record again to start a new conversation.</small>';
});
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
$('#cancelSttButton').addEventListener('click', () => {
  chunkQueue.length = 0;
  if (state.currentSttRequest) window.voiceAnswer.cancelRequest(state.currentSttRequest);
  $('#cancelSttButton').classList.add('hidden');
});
$('#cancelAnswerButton').addEventListener('click', () => {
  state.answerQueue.length = 0;
  if (state.currentAnswerRequest) window.voiceAnswer.cancelRequest(state.currentAnswerRequest);
  $('#cancelAnswerButton').classList.add('hidden');
});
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
$('#sttProvider').addEventListener('change', toggleSttSettings);
$('#refreshModels').addEventListener('click', () => loadOllamaModels());
$('#ollamaUrl').addEventListener('change', () => loadOllamaModels());
$('#codexLogin').addEventListener('click', async () => {
  const output = $('#codexLoginOutput');
  output.textContent = 'Opening your browser to sign in…\n';
  output.classList.remove('hidden');
  const result = await window.voiceAnswer.loginCodex();
  if (!result.ok) output.textContent += result.error;
});
window.voiceAnswer.onCodexLoginOutput(text => {
  const output = $('#codexLoginOutput');
  output.classList.remove('hidden');
  output.textContent += text;
  output.scrollTop = output.scrollHeight;
  if (/ChatGPT connected/.test(text)) refreshCodexStatus();
});
window.voiceAnswer.onAnswerDelta(({ requestId, delta }) => {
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
  const result = await window.voiceAnswer.saveSettings({ apiKey: $('#apiKey').value, language: $('#language').value, sttProvider: $('#sttProvider').value, localWhisperModel: $('#localWhisperModel').value, sttQuality: $('#sttQuality').value, technicalVocabulary: $('#technicalVocabulary').value.trim(), pauseDuration: Number($('#pauseDuration').value), shortcut: $('#shortcut').dataset.accelerator, responseShortcut: $('#responseShortcut').dataset.accelerator, answerProvider: $('#answerProvider').value, responseQuality: $('#responseQuality').value, ollamaUrl: $('#ollamaUrl').value.trim(), ollamaModel: $('#ollamaModel').value.trim(), autoAnswer: $('#autoAnswer').checked, questionsOnly: $('#questionsOnly').checked, answerOnStop: $('#answerOnStop').checked, minimizeToTray: $('#minimizeToTray').checked, launchAtLogin: $('#launchAtLogin').checked, systemPrompt: $('#systemPrompt').value });
  $('#apiKey').value = '';
  $('#saveMessage').textContent = result.ok === false ? result.error : result.responseShortcutOk === false ? 'Settings saved. The answer shortcut is already in use.' : 'Settings saved.';
  await loadSettings();
});
window.voiceAnswer.onCaptureCommand(command => {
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
  state.history = await window.voiceAnswer.getMemory();
  let migrated = false;
  state.history.forEach(item => { if (!item.id) { item.id = crypto.randomUUID(); migrated = true; } });
  if (migrated) await window.voiceAnswer.saveMemory(state.history);
  renderTranscript();
  renderHistory();
  const lastAnswer = [...state.history].reverse().find(item => item.answer)?.answer;
  if (lastAnswer) {
    renderAssistant($('#answer'), lastAnswer);
  }
  await loadSettings();
}

initialize();
