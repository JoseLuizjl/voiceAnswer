# Escuta AI

Aplicativo desktop Electron para capturar e transcrever áudio continuamente em três modos:

- **Geral:** captura simultaneamente o áudio do computador e o microfone, mantendo as fontes separadas.
- **Som do PC:** vídeos, reuniões, ligações e qualquer saída capturável pelo sistema.
- **Meu microfone:** somente a voz do usuário.

Também gera respostas ou resumos opcionais com base na transcrição usando OpenAI ou Ollama local, funciona minimizado na bandeja e possui atalho global configurável.

No modo geral, as duas fontes são processadas em canais separados. Cada fala recebe a etiqueta **Áudio PC** em roxo ou **Mic** em verde, tanto na tela ao vivo quanto no histórico.

## Memória e contexto

As transcrições e as respostas da IA são armazenadas localmente em `conversation-memory.json`, dentro da pasta de dados do aplicativo. A memória é restaurada após reiniciar o Escuta AI e todo o diálogo acumulado é enviado ao provedor escolhido a cada nova fala. O botão **Limpar memória** inicia um contexto novo e remove o arquivo local.

A tela **Histórico** exibe todas as falas e respostas salvas. É possível selecionar uma ou várias falas e usar **Responder selecionado**; o modelo recebe a seleção como foco e mantém o restante da memória como contexto.

O **System Prompt global**, nos Ajustes, define o comportamento permanente da IA. Na tela Histórico, o campo **Prompt para esta resposta** aplica uma instrução apenas às falas selecionadas. Também há atalhos para resumir, extrair tarefas, responder uma pergunta ou explicar o conteúdo.

Todo modelo possui um limite de contexto. Conversas maiores do que o limite aceito pelo modelo precisarão futuramente de resumo ou busca de memória; o aplicativo não descarta trechos por conta própria.

## Executar

Requisitos: Node.js 20+ e uma chave de API da OpenAI.

```bash
npm install
npm start
```

Abra **Ajustes**, informe a chave e salve. A chave é criptografada usando o cofre nativo exposto pelo Electron (`safeStorage`) e nunca é enviada ao renderer.

## Respostas locais com Ollama

A transcrição continua usando a OpenAI, mas o texto transcrito pode ser respondido inteiramente no computador pelo Ollama:

```bash
ollama pull llama3.2
```

Em **Ajustes → Provedor das respostas**, selecione **Ollama — local** e mantenha o endereço padrão `http://127.0.0.1:11434`. O aplicativo consulta `/api/tags`, lista os modelos disponíveis e permite trocar o modelo pelo seletor. Use o botão de atualização depois de baixar um modelo novo. O contexto completo e o novo trecho são enviados para `/api/chat`, sem enviar esse texto à OpenAI para gerar a resposta.

## Gerar instaladores

No Windows:

```bash
npm run dist:win
```

No Linux:

```bash
npm run dist:linux
```

Os artefatos são gerados em `release/`.

## Captura por plataforma

- **Windows:** usa o áudio loopback da tela principal pelo `desktopCapturer` do Electron. Funciona mesmo sem compartilhar a tela com outra pessoa; o vídeo é descartado imediatamente após obter o stream.
- **Linux:** captura de áudio do sistema depende de PipeWire e do portal de desktop da distribuição. Em alguns ambientes, é necessário selecionar a fonte/monitor de saída manualmente ou configurar um dispositivo monitor no PulseAudio/PipeWire.
- **Microfone:** usa `getUserMedia`, com cancelamento de eco e redução de ruído quando disponíveis.

## Como funciona

O renderer usa detecção local de atividade de voz para identificar pausas. Cada fala em Opus/WebM é encerrada e enviada separadamente depois do período de silêncio configurado (0,6 a 1,8 segundo), em vez de agrupar tudo em um texto contínuo. Um limite de 30 segundos evita segmentos excessivamente longos. O processo principal envia cada fala ao endpoint de transcrição e, se habilitado, envia o texto ao provedor de respostas escolhido. Nenhum áudio é gravado em disco; transcrições e respostas ficam na memória persistente local até o usuário apagá-las.

O detector de voz calibra seu limite conforme o ruído de cada fonte, preservando vozes baixas e áudio comprimido de Discord, Google Meet e Microsoft Teams. O modo de alta precisão usa `gpt-transcribe` com contexto das falas anteriores e um vocabulário técnico configurável. Português e termos em inglês podem coexistir no mesmo trecho.

Transcrição e geração de respostas usam filas independentes: um modelo local lento não interrompe a captura nem impede o envio das próximas falas ao STT. A análise de áudio reutiliza buffers e atualiza a visualização em frequência reduzida para manter baixo uso de CPU. O Chromium permanece ativo em segundo plano enquanto o aplicativo estiver minimizado na bandeja.

Durante uma requisição, **Interromper STT** aborta a transcrição atual e **Interromper** cancela a resposta OpenAI/Ollama ou encerra o processo Codex. **Regenerar** pede uma nova resposta para a mesma fala usando a memória atual.

As respostas são armazenadas como texto UTF-8 e renderizadas com Markdown seguro. Há suporte a títulos, listas, links, tabelas, citações, código inline, blocos de código com destaque de sintaxe e botão de cópia. Fórmulas LaTeX usam KaTeX com `$...$`, `$$...$$`, `\\(...\\)` e `\\[...\\]`. O HTML gerado é sanitizado com DOMPurify antes de ser exibido.

As respostas automáticas podem ser desativadas ou limitadas somente a perguntas. O detector considera pontuação e palavras interrogativas em português e inglês. O atalho configurável **Responder agora** fecha o trecho atual, envia-o para a fila de respostas e continua a captura em um novo trecho. Um cronômetro mostra o tempo total da captura; a opção **Responder ao parar** força a resposta do último trecho ao encerrar.

Os Ajustes são divididos em **Geral**, **IA e transcrição** e **Atalhos**. Na aba Atalhos, o usuário pode alterar tanto o comando global de captura quanto o comando Responder agora; conflitos com atalhos já usados pelo sistema são informados ao salvar.

## Segundo plano

Fechar a janela mantém o processo na bandeja; minimizar também oculta a janela quando **Minimizar para a bandeja** está ativo. Captura, STT, cronômetro e filas continuam funcionando porque o throttling de segundo plano do Chromium está desativado. O menu da bandeja permite abrir, iniciar/parar captura e sair de verdade. Com **Iniciar com o sistema**, o aplicativo abre usando `--hidden`. Apenas uma instância pode rodar por vez.

As respostas possuem três perfis. Na OpenAI, **Rápida** usa `gpt-5.6-luna`, **Equilibrada** usa `gpt-5.6-terra` e **Melhor qualidade** usa `gpt-5.6-sol`. No Ollama, o perfil controla temperatura, janela de contexto e tamanho máximo da resposta; `keep_alive` mantém o modelo carregado por 30 minutos para reduzir a latência entre falas.

OpenAI e Ollama enviam respostas por streaming, exibindo texto UTF-8 à medida que os tokens chegam. Ao concluir, o texto é renderizado como Markdown, código e LaTeX. A OpenAI recebe uma chave estável de cache de prompt para reaproveitar o prefixo repetido da memória da conversa.

## ChatGPT subscription (Codex OAuth)

Nas respostas, o provedor **ChatGPT subscription — Codex OAuth** delega autenticação e execução ao Codex CLI oficial. O aplicativo consulta `codex login status`, inicia `codex login --device-auth` quando solicitado e nunca lê os tokens. As respostas rodam de forma efêmera e com sandbox somente leitura. É necessário ter o Codex CLI instalado. A assinatura não substitui a chave da API usada pelo endpoint de transcrição de arquivos.

## Privacidade e custos

O áudio capturado é enviado à OpenAI enquanto a captura está ativa. O uso da API tem custos conforme a conta do usuário. Use o aplicativo apenas com conhecimento e consentimento das pessoas gravadas e siga a legislação local.

Documentação oficial usada na implementação: [GPT Transcribe](https://developers.openai.com/api/docs/models/gpt-transcribe) e [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create).
