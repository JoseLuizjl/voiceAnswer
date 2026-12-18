# Voice Answer

Record your microphone, computer audio or both. Follow the live transcript, then select passages in History to ask a question or extract tasks.

## Run locally

Use Node.js 22 or later.

```sh
npm ci
npm start
```

In **Settings → Speech and AI**, choose a transcription engine and an answer provider. On 64-bit Windows, whisper.cpp downloads its model on first use. OpenAI transcription requires an API key.

For local answers, run Ollama and select an installed model. You can also use an OpenAI key or connect your ChatGPT account. Turn off **Answer automatically** in General if you only want a transcript.

Choose an audio source and press **Ctrl + Shift + Space** to start or stop. **Ctrl + Shift + Enter** sends the current passage without stopping the recording.

## Privacy

Transcripts and answers stay in your app data until you clear history. OpenAI transcription sends audio to OpenAI. Remote answer providers receive transcript text and conversation context. For local processing, use whisper.cpp and a local Ollama model.
