# Super Compartilhar Tela

Transmite tela (com áudio do sistema) e câmera, via WebRTC P2P, para quem estiver no canal de voz do Discord.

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
3. Clique **Compartilhar tela** e escolha uma janela. Depois **Adicionar janela** para incluir outras — só as escolhidas vão ao ar.
4. A qualidade pode ser trocada durante a transmissão. As janelas dividem o teto de Mbps escolhido.

### Várias janelas, destaque e mosaico

Cada janela é um stream próprio (sem canvas, sem recompressão) e o mosaico é montado com CSS em quem assiste.

- **Apresentador**: clica numa janela para **destacar para todos**; clica de novo para voltar ao mosaico. A janela em destaque fica com a banda toda e as outras caem para 150 kbps, continuando no ar para a troca ser instantânea.
- **Quem assiste**: no mosaico, clica em qualquer janela para maximizar **só para si**. Durante um destaque do apresentador, a escolha dele manda; ao sair do destaque, cada um volta ao que tinha escolhido.
- **Som**: o navegador não deixa um vídeo começar com áudio sozinho, então quem assiste entra mudo e clica em **Ativar som** uma vez. Sem isso o `play()` falhava e a tela ficava preta.
- O apresentador vê no cabeçalho a resolução, os fps e os Mbps que estão realmente saindo, e um aviso quando o gargalo é a banda ou a CPU.
- Fechar uma janela no navegador tira ela do ar nos dois lados; o aviso vai pelo canal de dados, porque o `close` da chamada não é confiável.

Não dá para seguir automaticamente a janela que está em foco no sistema: o navegador não tem acesso a essa informação.

Enquanto a app não é distribuída, só você e membros do Team da app podem iniciar a Activity.

Dev local: `npm run dev` → `http://localhost:5173/?room=teste&host` (host) e `?room=teste` (espectador).
