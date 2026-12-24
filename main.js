import '@fontsource-variable/archivo/wdth.css' // embutida no build: o proxy do Discord barra fonte de CDN
import Peer from 'peerjs'
import { version } from './package.json' // import nomeado: o Vite só embute o campo usado, não o package.json inteiro

const $ = id => document.getElementById(id)
const status = (text, state = '') => {
  $('status').textContent = text
  $('status').dataset.state = state
}
const q = new URLSearchParams(location.search)
const isHost = q.has('host')
document.body.classList.add(isHost ? 'host' : 'viewer')
const env = import.meta.env
// discreto no canto, mas suficiente pra saber o que está no ar: versão + commit do deploy (quando o Vercel expõe)
const sha = env.VITE_VERCEL_GIT_COMMIT_SHA
$('ver').textContent = `v${version}${sha ? ' · ' + sha.slice(0, 7) : ''}`
$('ver').title = sha ? `Versão ${version}, commit ${sha.slice(0, 7)}` : `Versão ${version} (local)`
const publicUrl = env.VITE_VERCEL_PROJECT_PRODUCTION_URL ? 'https://' + env.VITE_VERCEL_PROJECT_PRODUCTION_URL : location.origin
let room = q.get('room')
let openLink = url => open(url)

if (q.has('frame_id')) {
  // Dentro do Discord (Activity): toda rede passa pelo proxy do Discord, a sala é o canal de voz
  const { DiscordSDK, patchUrlMappings } = await import('@discord/embedded-app-sdk')
  patchUrlMappings([{ prefix: '/peerjs', target: '0.peerjs.com' }])
  const sdk = new DiscordSDK(env.VITE_DISCORD_CLIENT_ID)
  room = sdk.channelId
  // ready() espera pra sempre se o Discord recusar o handshake (VITE_DISCORD_CLIENT_ID faltando ou errado no build)
  const ready = Promise.race([sdk.ready().then(() => true), new Promise(r => setTimeout(r, 8000, false))])
  openLink = async url => {
    if (await ready) return sdk.commands.openExternalLink({ url })
    status('O Discord não respondeu: confira VITE_DISCORD_CLIENT_ID no Vercel e faça redeploy', 'err')
  }
}
if (!room) {
  room = crypto.randomUUID().slice(0, 8)
  history.replaceState(null, '', `?room=${room}`)
}

// TURN próprio (api/turn.js): os TURN embutidos no PeerJS (*.turn.peerjs.com) saíram do ar
// com prazo: esse await trava o resto do arquivo, e sem relay a transmissão ainda funciona na maioria das redes
const turn = await fetch('/api/turn', { signal: AbortSignal.timeout(5000) })
  .then(r => (r.ok ? r.json() : []))
  .catch(() => [])
const peerOpts = { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, ...turn] } }

// Vários podem transmitir na mesma sala, cada um num slot numerado. O id é a própria descoberta:
// não dá pra perguntar ao servidor quem está na sala (listAllPeers é @deprecated e o servidor
// público exige liberação manual), então quem transmite tenta 1, 2, 3, 4 e fica no primeiro livre.
const SLOTS = 4
const slots = Array.from({ length: SLOTS }, (_, i) => `sct-${room}-${i + 1}`)
// ID-TAKEN destrói a instância do PeerJS, por isso cada tentativa precisa de um Peer novo.
// Só o 'open' vale como slot conquistado: aceitar timeout ou erro de rede como sucesso fazia
// quem chegou depois virar "transmissor" num slot que não era dele, mudo pra sala inteira.
// O prazo existe porque este await trava o arquivo todo: servidor mudo não pode virar tela branca.
const claim = id =>
  new Promise(r => {
    const p = id ? new Peer(id, peerOpts) : new Peer(peerOpts)
    let done = false
    const end = why => {
      if (done) return
      done = true
      if (why) p.destroy() // não deixa um peer meio-morto segurando socket
      r({ peer: why ? null : p, why })
    }
    p.once('open', () => end(null))
    p.once('error', e => end(e.type === 'unavailable-id' ? 'taken' : e.type))
    setTimeout(() => end('timeout'), 8000)
  })
// Tenta virar transmissor (primeiro slot livre) e, não achando, entra como quem assiste.
// Se o servidor de sinalização recusar — o público recusa quando está cheio —, insiste: sem peer
// a página não faz nada, e mandar a pessoa apertar F5 seria pior do que esperar.
let peer, broadcasting
for (let wait = 2000; !peer; wait = Math.min(wait * 2, 20000)) {
  let why = null
  // slot ocupado: tenta o próximo. Qualquer outro motivo é rede, e insistir nos outros
  // slots só repetiria o mesmo erro quatro vezes — melhor cair no retry lá embaixo.
  if (isHost)
    for (const id of slots) {
      ;({ peer, why } = await claim(id))
      if (peer || why !== 'taken') break
    }
  broadcasting = !!peer
  if (!peer && (why === 'taken' || !isHost)) ({ peer, why } = await claim())
  if (peer) break
  status(`Sem resposta do servidor de sinalização (${why}); tentando de novo…`, 'err')
  await new Promise(r => setTimeout(r, wait))
}
const me = peer.id
// quem pediu pra transmitir e não conseguiu precisa continuar vendo o motivo: um status solto aqui
// seria apagado pelo primeiro report(), e a pessoa ficaria só assistindo sem saber por quê
let note = ''
if (isHost && !broadcasting) {
  document.body.classList.replace('host', 'viewer')
  note = ` · a sala já tem ${SLOTS} transmitindo`
}

// id de janela é "dono/local" (ex.: "sct-abc-1/screen2"): sem o dono, o screen1 de um
// transmissor seria a mesma chave que o screen1 do outro, no palco e nos avisos.
const owner = id => id.slice(0, id.indexOf('/'))

const live = new Map() // id -> stream que estou recebendo, pra saber o que limpar
const focusOf = new Map() // dono -> janela que ele destacou; cada um manda só nas próprias
const links = new Map() // slot -> { conn, again }: uma ligação de dados por transmissor possível
const backoff = new Map() // slot -> quanto esperar antes de sondar de novo
const viewers = new Set() // quem está me assistindo (só enche se eu transmitir)
let mine = null // maximizar local: manda em tudo, mas só pra mim
let sound = false
let setFocus = () => {}

const report = () => {
  if (!broadcasting) {
    const on = [...links.values()].some(l => l.conn.open)
    return status(`${on ? 'Conectado' : 'Aguardando'}${note}`, note ? 'err' : on ? 'ok' : '')
  }
  status(`${viewers.size} ${viewers.size === 1 ? 'pessoa' : 'pessoas'} assistindo`, 'ok')
}

// Autoplay COM SOM é bloqueado pelo navegador: o play() falha e quem assiste fica com a tela preta.
// Era intermitente porque o getDisplayMedia só devolve faixa de áudio em alguns tipos de captura —
// com áudio, bloqueado; sem áudio, passava. Então todo vídeo entra mudo e o som liga num clique.
const play = v => {
  v.muted = v.dataset.own === '1' || !sound // a própria tela sempre muda: microfonia
  v.volume = $('volume').valueAsNumber
  v.play().catch(() => {}) // play() explícito: o atributo autoplay sozinho não garante nada
}
const setSound = on => {
  sound = on
  $('mute').ariaPressed = String(on)
  document.querySelectorAll('main video').forEach(play)
  $('sound').hidden = true
}
$('sound').onclick = () => setSound(true)
$('mute').onclick = () => {
  if (!sound && !$('volume').valueAsNumber) $('volume').value = 1 // ligar o som no volume zero pareceria quebrado
  setSound(!sound)
}
$('volume').oninput = () => setSound($('volume').valueAsNumber > 0)

// ---------- como a pessoa vê: tela cheia, janela flutuante e barras escondidas ----------
// dentro do Discord o iframe pode não ter permissão pra isso: melhor sem botão do que com botão morto
$('full').hidden = !document.fullscreenEnabled
$('pip').hidden = !document.pictureInPictureEnabled
const setCine = on => {
  document.body.classList.toggle('cine', on)
  $('cine').ariaPressed = String(!on)
  $('cine').ariaLabel = on ? 'Fixar barras' : 'Soltar barras'
  $('cine').title = $('cine').ariaLabel + ' (H)'
}
let idle
let revealed = false // toque que só serviu pra trazer as barras de volta: não pode também ampliar a janela
const wake = e => {
  if (e?.type === 'pointerdown') revealed = e.pointerType !== 'mouse' && document.body.classList.contains('idle')
  document.body.classList.remove('idle')
  clearTimeout(idle)
  idle = setTimeout(() => {
    // mouse em cima de uma barra ou lista de opções aberta: a pessoa está usando, não some
    const busy = document.activeElement?.matches('select') || (matchMedia('(hover: hover)').matches && document.querySelector('header .glass:hover, footer .glass:hover'))
    busy ? wake() : document.body.classList.add('idle')
  }, 2500)
}
for (const s of document.querySelectorAll('select')) s.addEventListener('change', () => s.blur())
for (const e of ['pointermove', 'pointerdown', 'keydown']) addEventListener(e, wake)
$('cine').onclick = () => setCine(!document.body.classList.contains('cine'))
$('full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {})
document.onfullscreenchange = () => {
  const on = !!document.fullscreenElement
  if (on) setCine(true)
  $('full').ariaLabel = on ? 'Sair da tela cheia' : 'Tela cheia'
  $('full').title = $('full').ariaLabel + ' (F)'
}
$('pip').onclick = () => {
  if (document.pictureInPictureElement) return document.exitPictureInPicture()
  // a de outra pessoa primeiro: ninguém quer a própria tela flutuando em cima dela mesma
  const v = document.querySelector('#stage video:not([hidden], [data-own])') ?? document.querySelector('main video:not([hidden])')
  v?.requestPictureInPicture().catch(() => {})
}
addEventListener('keydown', e => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.target.matches('select')) return
  const b = $({ f: 'full', m: 'mute', h: 'cine' }[e.key.toLowerCase()])
  if (b?.checkVisibility()) b.click()
})

// cada janela compartilhada é um vídeo no mosaico; a câmera própria fica por cima, num canto.
// Câmera de outra pessoa entra como tile: com dois transmissores o canto não teria dono único.
const tile = (id, stream, own) => {
  let v = $('stage').querySelector(`[data-id="${id}"]`)
  if (!v) {
    v = Object.assign(document.createElement('video'), { autoplay: true, playsInline: true })
    v.dataset.id = id
    if (own) v.dataset.own = '1'
    v.onclick = () => revealed || onTile(id)
    const box = Object.assign(document.createElement('figure'), { className: 'tile' })
    const btn = document.createElement('button') // o clique no vídeo não existe pra quem usa teclado
    btn.className = 'glass'
    btn.onclick = v.onclick
    const name = document.createElement('figcaption')
    name.className = 'glass'
    // ninguém informa nome na sala; o número do slot é o que distingue um transmissor do outro
    const cam = id.endsWith('/cam')
    name.textContent = own ? 'Sua tela' : `${cam ? 'Câmera' : 'Tela'} do transmissor ${owner(id).split('-').pop()}`
    box.append(v, name, btn)
    $('stage').append(box)
    wake()
  }
  v.srcObject = stream
  play(v)
  // só oferece o botão se há som pra liberar: captura de janela costuma vir sem faixa de áudio
  if (!own && !sound && stream.getAudioTracks().length) $('sound').hidden = false
  relayout()
}
// só o som de um aplicativo: toca num vídeo escondido fora do palco, pra não abrir um quadro preto no mosaico
const soundOnly = (id, stream) => {
  const v = Object.assign(document.createElement('video'), { hidden: true, playsInline: true, srcObject: stream })
  v.dataset.id = id
  document.querySelector('main').append(v)
  play(v)
  if (!sound) $('sound').hidden = false
  relayout()
}
const untile = id => {
  const v = document.querySelector(`main [data-id="${id}"]`)
  ;(v?.closest('.tile') ?? v)?.remove()
  relayout()
}
const actionOf = (id, own) =>
  own ? (focusOf.get(me) === id ? 'Tirar destaque' : 'Destacar para todos')
  : id === mine ? 'Voltar ao mosaico'
  : 'Ampliar só para mim'
// quem maximizou local manda em tudo; senão, cada dono esconde as janelas que ele mesmo não destacou.
// O que some continua chegando (a 150 kbps), pra troca de destaque ser instantânea.
const relayout = () => {
  const stage = $('stage')
  let n = 0
  for (const v of stage.querySelectorAll('video')) {
    const id = v.dataset.id
    const f = focusOf.get(owner(id))
    v.hidden = mine ? id !== mine : !!f && f !== id
    v.parentElement.hidden = v.hidden
    v.parentElement.lastChild.textContent = actionOf(id, v.dataset.own === '1')
    if (!v.hidden) n++
  }
  // testa cada número de colunas e fica com o que dá a maior imagem 16:9: em pé, duas telas vão empilhadas
  const { clientWidth: w, clientHeight: h } = document.querySelector('main')
  const size = c => Math.min(w / c, ((h / Math.ceil(n / c)) * 16) / 9)
  let cols = 1
  for (let c = 2; c <= n; c++) if (size(c) > size(cols)) cols = c
  stage.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`
  $('vol').hidden = ![...live.values()].some(s => s.getAudioTracks().length)
}
new ResizeObserver(() => relayout()).observe(document.querySelector('main'))
const onTile = id => {
  if (owner(id) === me) return setFocus(focusOf.get(me) === id ? null : id) // minha janela: destaco pra quem assiste
  mine = mine === id ? null : id // janela de outra pessoa: maximizo só pra mim
  relayout()
}

// ---------- papel de quem assiste: vale pra todo mundo, inclusive pra quem transmite ----------
// é por aqui que dois transmissores se veem — cada um liga nos slots dos outros

const remove = id => {
  if (!live.delete(id)) return
  untile(id)
  if (mine === id) mine = null
}
const forgetPeer = p => {
  for (const id of [...live.keys()]) if (owner(id) === p) remove(id)
  focusOf.delete(p)
  relayout()
  report()
}
const dial = to => {
  if (to === me) return
  // tira a antiga de links ANTES de fechar: o 'close' dela é síncrono e cairia no again(),
  // que agendaria um dial() extra pra depois derrubar justamente a ligação nova
  const old = links.get(to)
  links.delete(to)
  old?.conn.close()
  const conn = peer.connect(to)
  const again = () => {
    if (links.get(to)?.conn !== conn) return // já existe tentativa mais nova
    links.delete(to)
    conn.close()
    forgetPeer(to)
    // slot vazio é o caso normal (ninguém transmitindo ali), então a sondagem vai afrouxando em vez
    // de martelar o servidor público a cada 5 s × 4 slots × cada pessoa na sala
    const wait = Math.min((backoff.get(to) ?? 1500) * 1.8, 8000)
    backoff.set(to, wait)
    setTimeout(() => dial(to), wait)
  }
  links.set(to, { conn, again })
  conn.on('error', again)
  // rede bloqueada: o ICE emite 'error' (sem 'close') ou fica preso em 'checking' pra sempre, então tem prazo
  setTimeout(() => links.get(to)?.conn === conn && !conn.open && again(), 15000)
  conn.on('data', d => {
    if (!d || typeof d !== 'object') return
    if ('gone' in d) {
      remove(d.gone)
      relayout()
    }
    if ('focus' in d) {
      d.focus ? focusOf.set(to, d.focus) : focusOf.delete(to)
      // eu tinha maximizado uma janela que o dono acabou de parar: o maximizar perdeu o sentido
      if (mine && owner(mine) === to && d.focus && d.focus !== mine) mine = null
      relayout()
    }
  })
  conn.on('open', () => {
    backoff.delete(to) // conectou: se cair, volta a tentar rápido
    report()
    // o 'close' do PeerJS demora (ou nunca vem) quando o outro lado cai; o estado do WebRTC avisa em segundos
    const pc = conn.peerConnection
    pc.addEventListener('connectionstatechange', () => ['disconnected', 'failed'].includes(pc.connectionState) && conn.close())
  })
  conn.on('close', again)
}
peer.on('call', c => {
  const { id, kind } = c.metadata
  c.answer()
  c.on('stream', s => {
    if (live.get(id) === s) return // o PeerJS avisa de novo a cada faixa do mesmo stream
    live.set(id, s)
    kind === 'audio' ? soundOnly(id, s) : tile(id, s, false)
  })
  c.on('close', () => {
    if (live.get(id) !== c.remoteStream) return
    remove(id)
    relayout()
  })
  c.on('error', () => status('O vídeo não chegou: a rede bloqueou', 'err'))
})
peer.on('error', e => {
  if (e.type === 'peer-unavailable') {
    // slot vazio. O PeerJS avisa no Peer, não na conexão, e só dá o id na mensagem:
    // "Could not connect to peer <id>". Se não casar com nenhum slot, é espectador que saiu.
    const to = slots.find(s => e.message.includes(s))
    return void links.get(to)?.again()
  }
  status('Erro: ' + e.type, 'err')
})
slots.forEach((s, i) => setTimeout(() => dial(s), i * 300)) // escalonado pra não sair tudo de uma vez
if (!broadcasting) {
  $('go').onclick = $('goToo').onclick = () => openLink(`${publicUrl}/?room=${room}&host`)
  $('go').disabled = false
}
report()

// ---------- papel de quem transmite: só pra quem ocupou um slot ----------

if (broadcasting) {
  // ponytail: P2P em malha, o upload de cada um = bitrate × pessoas, e agora são vários subindo;
  // acima de ~3 assistindo por transmissor trocar por um SFU (Cloudflare Realtime)
  const shares = new Map() // id -> { stream, kind }: uma entrada por janela, mais a câmera
  const conns = new Set() // canais de dados de quem me assiste: por onde o destaque é avisado
  let calls = []
  let next = 1
  const myFocus = () => focusOf.get(me) ?? null
  const screens = () => [...shares].filter(([, s]) => s.kind === 'screen')
  // termômetro: sem número, "ficou ruim" não dá pra investigar. qualityLimitationReason diz na hora
  // se o gargalo é banda ou CPU, e a resolução mostra quando o 1080p está saindo em 540p.
  let last
  setInterval(async () => {
    const f = myFocus()
    const c = calls.find(c => c.metadata.kind === 'screen' && (!f || c.metadata.id === f))
    const report_ = c && (await c.peerConnection?.getStats().catch(() => null))
    let s
    report_?.forEach(r => r.type === 'outbound-rtp' && r.kind === 'video' && (s = r))
    if (!s?.frameHeight) return void ($('gauge').textContent = '')
    const prev = last
    last = s
    const mbps = prev?.ssrc === s.ssrc && s.timestamp > prev.timestamp ? ((s.bytesSent - prev.bytesSent) * 8) / (s.timestamp - prev.timestamp) / 1e3 : 0
    const why = { cpu: 'CPU', bandwidth: 'banda' }[s.qualityLimitationReason]
    $('gauge').textContent = `${s.frameWidth}×${s.frameHeight} ${Math.round(s.framesPerSecond || 0)}fps ${mbps.toFixed(1)} Mbps${why ? ` · limitado por ${why}` : ''}`
    $('gauge').classList.toggle('warn', !!why)
  }, 2000)

  const quality = () => {
    const [height, fps, mbps] = $('quality').value.split(',').map(Number)
    return { height, fps, bitrate: mbps * 1e6 }
  }
  const screenVideo = () => {
    const { height, fps } = quality()
    return { frameRate: { ideal: fps, max: fps }, ...(height && { height: { max: height } }) }
  }
  // ajusta o rate-control do codificador; quem decide o que sacrificar sob pressão é o degradationPreference
  const hint = () => (quality().fps > 30 ? 'motion' : 'detail')
  // setParameters() rejeita se outro get/set do mesmo sender ainda estiver no caminho — e o teto de banda
  // simplesmente não entra. Aí o Chrome manda 1080p60 no default dele (~2,5 Mbps) e a tela parece 480p.
  // Acontecia direto: drop() e setFocus() chamavam isto duas vezes no mesmo tick. Uma fila sequencial resolve.
  let queue = Promise.resolve()
  const tune = () => (queue = queue.then(apply, apply))
  const apply = async () => {
    const { bitrate } = quality()
    const f = myFocus()
    for (const c of [...calls]) {
      // em destaque, a janela escolhida leva a banda toda e as outras ficam no mínimo (continuam indo, pra troca ser instantânea);
      // no mosaico, as janelas dividem o teto, senão 3 janelas gastariam 3× o que está escrito no seletor
      const parked = c.metadata.kind === 'screen' && f && c.metadata.id !== f
      const max =
        c.metadata.kind !== 'screen' ? 2_000_000
        : parked ? 150_000
        : f ? bitrate
        : bitrate / Math.max(screens().length, 1)
      for (const s of c.peerConnection?.getSenders() ?? []) {
        if (s.track?.kind !== 'video') continue
        const p = s.getParameters()
        if (!p.encodings?.[0]) continue
        p.encodings[0].maxBitrate = max
        // parada: em 150 kbps o 1080p sairia a um quadro a cada vários segundos, e a troca de destaque
        // mostraria um quadro preto. Em 1/4 da resolução, 150 kbps dão imagem de verdade.
        p.encodings[0].scaleResolutionDownBy = parked ? 4 : 1
        // sem isto o navegador escolhe sozinho: com a dica 'motion' ele segura os 60 fps e derruba a
        // resolução — é exatamente o "1080p que parece 480p". Preferimos perder quadros a perder nitidez.
        p.degradationPreference = 'maintain-resolution'
        await s.setParameters(p).catch(() => {})
      }
    }
  }
  // ---------- som: só o do aplicativo escolhido, pra não levar as vozes da chamada junto ----------
  // Sem windowAudio, o Chrome manda o som do PC INTEIRO ao compartilhar uma janela. Pedindo 'window' ele isola
  // o aplicativo, mas onde não sabe isolar volta calado pro som do PC; por isso só pedimos onde funciona
  // (Chromium 146+ no Windows 11, 150+ no macOS) e, fora daí, a janela vai muda.
  let perApp = false
  navigator.userAgentData?.getHighEntropyValues(['platformVersion', 'fullVersionList']).then(u => {
    const chromium = parseInt(u.fullVersionList?.find(b => b.brand === 'Chromium')?.version) || 0
    const os = parseInt(u.platformVersion) || 0 // no Windows, 13 ou mais quer dizer Windows 11
    perApp = (u.platform === 'Windows' && os >= 13 && chromium >= 146) || (u.platform === 'macOS' && os >= 15 && chromium >= 150)
  }).catch(() => {})
  let tipTimer
  const tip = text => {
    $('tip').textContent = text
    $('tip').hidden = false
    clearTimeout(tipTimer)
    tipTimer = setTimeout(() => ($('tip').hidden = true), 9000)
  }
  const capture = async () => {
    const mode = $('audio').value
    if (mode === 'off') return navigator.mediaDevices.getDisplayMedia({ video: screenVideo(), audio: false })
    const pc = mode === 'pc'
    // navegador que não conhece a opção nem chega a lê-la: é assim que dá pra saber se ela valeu
    let honored = false
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: screenVideo(),
      audio: { restrictOwnAudio: true }, // o som desta página é o dos outros transmissores: não devolve pra eles
      systemAudio: pc ? 'include' : 'exclude',
      get windowAudio() {
        honored = true
        return pc ? 'system' : perApp ? 'window' : 'exclude'
      },
    })
    if (pc) return stream
    const surface = stream.getVideoTracks()[0].getSettings().displaySurface
    if (surface === 'browser') return stream // aba: o som sempre foi só dela
    // cinto e suspensório: melhor ir sem som do que vazar a conversa
    if (surface !== 'window' || !perApp || !honored)
      stream.getAudioTracks().forEach(t => {
        t.stop()
        stream.removeTrack(t)
      })
    if (surface === 'monitor') tip('A tela inteira vai sem som, para não levar as vozes da chamada. Para mandar o som do jogo, clique em Adicionar som e escolha a janela dele.')
    else if (!stream.getAudioTracks().length)
      tip(perApp && honored ? 'Esta janela está sem som. Para incluir, marque a opção de áudio ao escolher a janela.'
        : 'Este navegador não separa o som por janela, então ela vai sem som. Uma aba do Chrome vai com som, sem as vozes.')
    return stream
  }
  // Tela inteira com o som de um aplicativo só: captura a janela dele e manda apenas o áudio.
  // getDisplayMedia não existe sem vídeo; a faixa fica viva (parada, o navegador pode encerrar a captura
  // toda) no mínimo possível, e nunca é enviada.
  const captureSound = async () => {
    let honored = false
    const raw = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { max: 1 }, height: { max: 180 } },
      audio: { restrictOwnAudio: true },
      systemAudio: 'exclude',
      monitorTypeSurfaces: 'exclude',
      get windowAudio() {
        honored = true
        return perApp ? 'window' : 'exclude'
      },
    })
    const surface = raw.getVideoTracks()[0].getSettings().displaySurface
    if (raw.getAudioTracks().length && (surface === 'browser' || (surface === 'window' && perApp && honored))) return raw
    raw.getTracks().forEach(t => t.stop())
    tip(perApp && honored ? 'Não veio som. Escolha a janela ou aba e deixe marcada a opção de áudio.'
      : 'Este navegador não separa o som por janela. Escolha uma aba do Chrome e marque a opção de áudio.')
  }
  const call = (id, to) => {
    const { stream, kind } = shares.get(id)
    const c = peer.call(to, stream, { metadata: { id, kind } })
    calls.push(c)
    const pc = c.peerConnection
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'connected') return tune()
      // chamada morta segue com o codificador ligado pra ninguém: é o que vai comendo CPU e upload
      if (['failed', 'closed'].includes(pc.connectionState)) hangUp(c)
    })
  }
  const hangUp = c => {
    if (!calls.includes(c)) return
    calls = calls.filter(x => x !== c)
    c.close()
    tune()
  }
  // o 'close' do PeerJS não é confiável e cada espectador que volta entra com um id novo: sem isto os mortos
  // ficam em viewers/calls pra sempre, o host segue codificando pra eles e a transmissão vai ficando lenta.
  const forget = conn => {
    if (!conns.delete(conn)) return
    viewers.delete(conn.peer)
    calls.filter(c => c.peer === conn.peer).forEach(hangUp)
    conn.close() // reentra aqui, mas o conns.delete acima já fez a saída antecipada
    report()
  }
  const drop = id => {
    const gone = shares.get(id)
    ;(gone?.raw ?? gone?.stream)?.getTracks().forEach(t => t.stop())
    shares.delete(id)
    calls.filter(c => c.metadata.id === id).forEach(c => c.close())
    calls = calls.filter(c => c.metadata.id !== id)
    untile(id)
    // avisa na mão: o 'close' da chamada não chega de forma confiável e o quadro ficaria congelado lá
    conns.forEach(c => c.open && c.send({ gone: id }))
    if (myFocus() === id) setFocus(null) // a janela em destaque sumiu: todo mundo volta pro mosaico
    if (id.endsWith('/cam')) {
      $('cam').srcObject = null
      $('cam').hidden = true
      $('camBtn').ariaPressed = 'false'
    }
    // som sem nenhuma tela no ar ficaria tocando sem botão pra parar
    if (!screens().length) for (const [other, s] of [...shares]) if (s.kind === 'audio') drop(other)
    syncAdd()
    tune()
  }
  // botão de adicionar: aparece só enquanto há janela no ar, e mostra quantas são
  const syncAdd = () => {
    const n = screens().length
    $('screenBtn').ariaPressed = n ? 'true' : 'false'
    $('addBtn').hidden = $('audioBtn').hidden = !n
    $('audioBtn').ariaPressed = String([...shares.values()].some(s => s.kind === 'audio'))
    $('addBtn').lastChild.textContent = n > 1 ? `Adicionar (${n})` : 'Adicionar janela'
  }
  const shareSound = async () => {
    const raw = await captureSound()
    if (!raw) return
    const id = `${me}/audio${next++}`
    shares.set(id, { raw, stream: new MediaStream(raw.getAudioTracks()), kind: 'audio' })
    raw.getTracks().forEach(t => (t.onended = () => drop(id)))
    $('tip').hidden = true // o aviso pedia justamente isto
    if (!screens().length) return drop(id) // a tela parou enquanto o seletor estava aberto
    syncAdd()
    viewers.forEach(to => call(id, to))
  }
  const share = async kind => {
    const stream =
      kind === 'screen'
        ? await capture()
        : await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } })
    const id = `${me}/${kind === 'cam' ? 'cam' : 'screen' + next++}`
    shares.set(id, { stream, kind })
    const track = stream.getVideoTracks()[0]
    track.contentHint = hint()
    track.onended = () => drop(id) // a pessoa fechou a janela ou clicou em "parar de compartilhar" no navegador
    if (kind === 'cam') {
      $('cam').srcObject = stream
      $('cam').hidden = false
      play($('cam'))
    } else {
      tile(id, stream, true)
    }
    $(kind + 'Btn').ariaPressed = 'true'
    syncAdd()
    viewers.forEach(to => call(id, to))
    tune()
  }
  // cada transmissor decide o destaque das próprias janelas; as dos outros seguem no palco
  setFocus = id => {
    id ? focusOf.set(me, id) : focusOf.delete(me)
    conns.forEach(c => c.open && c.send({ focus: id ?? null }))
    relayout()
    tune()
  }

  const toggle = kind => {
    const ours = [...shares].filter(([, s]) => s.kind === kind)
    if (!ours.length) return kind === 'audio' ? shareSound() : share(kind)
    ours.forEach(([id]) => drop(id))
  }

  // quem me assiste abre uma ligação pra cá; outro transmissor abre nos dois sentidos
  // (ele me assiste, eu assisto ele), cada uma levando os avisos do seu dono
  peer.on('connection', conn => {
    conns.add(conn)
    conn.on('open', () => {
      viewers.add(conn.peer)
      // quem ligou é outro transmissor: ligo de volta na hora. Sem isto eu só veria a tela dele
      // na próxima sondagem do slot, que é lenta de propósito.
      if (slots.includes(conn.peer) && !links.get(conn.peer)?.conn.open) dial(conn.peer)
      report()
      shares.forEach((_, id) => call(id, conn.peer))
      conn.send({ focus: myFocus() }) // quem chega no meio já entra no estado certo
      // mesmo motivo do lado de quem assiste: o estado do WebRTC avisa em segundos, o 'close' pode nunca vir
      const pc = conn.peerConnection
      pc.addEventListener('connectionstatechange', () => ['disconnected', 'failed', 'closed'].includes(pc.connectionState) && forget(conn))
    })
    conn.on('close', () => forget(conn))
  })
  // cancelar o seletor do navegador não é erro
  const run = p => Promise.resolve(p).catch(e => e.name !== 'NotAllowedError' && status(e.message, 'err'))
  for (const kind of ['screen', 'cam', 'audio']) {
    $(kind + 'Btn').onclick = () => run(toggle(kind))
  }
  $('addBtn').onclick = () => run(share('screen'))
  // troca a qualidade ao vivo, sem reiniciar a transmissão
  $('quality').onchange = () => {
    for (const [, { stream }] of screens()) {
      const track = stream.getVideoTracks()[0]
      track.contentHint = hint()
      track.applyConstraints(screenVideo()).catch(e => status(e.message, 'err'))
    }
    tune()
  }
  $('start').onclick = () => $('screenBtn').click()
  $('start').disabled = false
  $('copy').hidden = false
  $('copy').onclick = async () => {
    const url = `${publicUrl}/?room=${room}`
    try {
      await navigator.clipboard.writeText(url)
    } catch {
      return prompt('Copie o link para assistir:', url) // sem permissão de área de transferência
    }
    $('copy').lastChild.textContent = 'Copiado!'
    setTimeout(() => ($('copy').lastChild.textContent = 'Copiar link'), 1500)
  }
}
document.querySelector('footer').inert = false
