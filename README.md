# Super Compartilhar Tela

Transmite tela (com áudio do sistema) e câmera, via WebRTC P2P, para quem estiver no canal de voz do Discord.
Até 4 pessoas podem transmitir ao mesmo tempo na mesma sala, e elas veem umas às outras.

- **Quem transmite** usa o navegador (Chrome/Edge): Discord não libera captura de tela dentro de Activities.
- **Quem assiste** abre a Activity no canal de voz (ou o link no navegador).
- Sinalização pelo servidor público do PeerJS (`0.peerjs.com`); relay (TURN) da Cloudflare via `api/turn.js` para quem não consegue conexão direta.

## Deploy

1. `npx vercel` (ou importe o repositório no Vercel; o Vite é detectado sozinho).
2. [Discord Developer Portal](https://discord.com/developers/applications) → New Application:
   - **Installation**: marque *Guild Install*.
   - **Activities → URL Mappings**:
     - `/` → `SEU-PROJETO.vercel.app`
     - `/peerjs` → `0.peerjs.com`
   - **Activities → Settings**: *Enable Activities*.
3. [Cloudflare](https://dash.cloudflare.com) → Realtime → TURN Server → Create (1 TB/mês grátis). Guarde o *Turn Token ID* e o *API Token*.
4. No Vercel → Settings → Environment Variables:
   - `VITE_DISCORD_CLIENT_ID` = Application ID do Discord
   - `TURN_KEY_ID` = Turn Token ID da Cloudflare
   - `TURN_KEY_API_TOKEN` = API Token da Cloudflare

   Depois faça **redeploy**: env nova só entra no próximo build.

Conferir: `https://SEU-PROJETO.vercel.app/api/turn` tem que devolver uma lista com `turn:` e `turns:`.

## Uso

1. Entre no canal de voz → 🚀 Activities → sua app.
2. Clique **📡 Transmitir**: abre o navegador na página de host da sala (= canal de voz).
3. Clique **Compartilhar tela** e escolha uma janela (deixe marcada a opção de áudio, se quiser som). Depois **Adicionar janela** para incluir outras — só as escolhidas vão ao ar.
4. A qualidade pode ser trocada durante a transmissão. As janelas dividem o teto de Mbps escolhido.

### Que som vai junto

O seletor de som, ao lado da qualidade, vale para a próxima janela compartilhada:

| Opção | Janela | Aba | Tela inteira |
|---|---|---|---|
| **Som da janela** (padrão) | só o do aplicativo | só o da aba | sem som |
| **Som do PC todo** | tudo, inclusive as vozes da chamada | só o da aba | tudo, inclusive as vozes |
| **Sem som** | — | — | — |

- Separar o som por janela exige Chromium 146+ no Windows 11 ou 150+ no macOS 15+. Fora disso o navegador mandaria o som do PC inteiro, então a janela vai **sem som**, com aviso. Uma aba do Chrome funciona em qualquer versão.
- Com a tela inteira não há como tirar só as vozes: o navegador entrega o som do PC já misturado. Para ter tela inteira com o som do jogo, compartilhe a tela e clique em **Adicionar som**: escolha a janela do jogo e só o áudio dela vai junto, sem abrir outro quadro.
- O isolamento é por aplicativo, não por janela: compartilhar a própria janela do Discord leva as vozes, e uma janela do Chrome leva o som de todas as abas (inclusive o Discord web). Nesse caso, compartilhe a aba.

### Atalhos

`F` tela cheia · `H` fixar ou soltar as barras (soltas, elas somem com o mouse parado) · `M` som

### Vários transmitindo ao mesmo tempo

Cada transmissor ocupa um **slot** numerado da sala (`sct-<sala>-1` até `-4`). Não existe registro de quem está na sala — o `listAllPeers` do PeerJS é `@deprecated` e o servidor público só libera sob pedido —, então o próprio id é a descoberta: quem vai transmitir tenta os slots em ordem e fica no primeiro livre; quem assiste liga em todos e trata slot vazio como "ninguém aqui".

- Quem chega depois do 4º entra só assistindo, com o aviso no cabeçalho.
- Quem está transmitindo também assiste: a tela dos outros entra no mesmo mosaico.
- Transmissor que entra avisa os outros na hora (liga neles, e eles ligam de volta). A sondagem dos slots vazios vai afrouxando até 8 s, pra não martelar o servidor público.
- Slot de quem sai fica livre e o próximo ocupa.

**Cuidado com a banda:** em malha, cada transmissor sobe `bitrate × pessoas assistindo`, e agora são vários subindo. A 720p30 (2,5 Mbps) dá pra ter 2 transmitindo e 3 assistindo tranquilo; a 1080p60 (8 Mbps) isso são 24 Mbps de upload **de cada um**. O termômetro no cabeçalho avisa com `limitado por banda`. Acima disso, o caminho é um SFU (Cloudflare Realtime), não ajuste de malha.

### Várias janelas, destaque e mosaico

Cada janela é um stream próprio (sem canvas, sem recompressão) e o mosaico é montado com CSS em quem assiste.

- **Apresentador**: clica numa janela para **destacar**; clica de novo para voltar. O destaque vale só para as janelas dele — as dos outros transmissores continuam no palco. A janela em destaque fica com a banda toda e as outras caem para 150 kbps em 1/4 da resolução, continuando no ar para a troca ser instantânea.
- **Quem assiste**: clica em qualquer janela para maximizar **só para si**, inclusive durante o destaque de um apresentador.
- **Câmera**: a sua fica no canto, como auto-visualização. A dos outros entra como mais um quadro do mosaico — com vários transmitindo, o canto não teria dono único.
- **Som de quem assiste**: o navegador não deixa um vídeo começar com áudio sozinho, então quem assiste entra mudo e clica em **Ativar som** uma vez. Sem isso o `play()` falhava e a tela ficava preta.
- O apresentador vê no cabeçalho a resolução, os fps e os Mbps que estão realmente saindo, e um aviso quando o gargalo é a banda ou a CPU.
- Fechar uma janela no navegador tira ela do ar nos dois lados; o aviso vai pelo canal de dados, porque o `close` da chamada não é confiável.

Não dá para seguir automaticamente a janela que está em foco no sistema: o navegador não tem acesso a essa informação.

Se o servidor de sinalização recusar a conexão (o público recusa quando está cheio), a página avisa e fica tentando sozinha — não precisa recarregar.

Enquanto a app não é distribuída, só você e membros do Team da app podem iniciar a Activity.

Dev local: `npm run dev` → `http://localhost:5173/?room=teste&host` (host) e `?room=teste` (espectador).
