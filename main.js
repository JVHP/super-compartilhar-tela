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
const hostId = 'sct-' + room

// Autoplay COM SOM é bloqueado pelo navegador: o play() falha e quem assiste fica com a tela preta.
// Era intermitente porque o getDisplayMedia só devolve faixa de áudio em alguns tipos de captura —
// com áudio, bloqueado; sem áudio, passava. Então todo vídeo entra mudo e o som liga num clique.
let sound = false
const play = v => {
  v.muted = isHost || !sound // o host nunca ouve a própria tela: microfonia
  v.play().catch(() => {}) // play() explícito: o atributo autoplay sozinho não garante nada
}
$('sound').onclick = () => {
  sound = true
  document.querySelectorAll('main video').forEach(play)
  $('sound').hidden = true
}

// cada janela compartilhada é um vídeo no mosaico; a câmera fica por cima, num canto
let onTile = () => {} // o que o clique num vídeo faz: destacar pra todos (host) ou maximizar só pra mim (espectador)
const tile = (id, stream, title) => {
  let v = $('stage').querySelector(`[data-id="${id}"]`)
  if (!v) {
    v = Object.assign(document.createElement('video'), { autoplay: true, playsInline: true })
    v.dataset.id = id
    v.onclick = () => onTile(id)
    $('stage').append(v)
  }
  v.title = title ?? ''
  v.srcObject = stream
  play(v)
  layout()
}
const untile = id => {
  $('stage').querySelector(`[data-id="${id}"]`)?.remove()
  layout()
}
// solo = uma janela ocupando o palco; o resto continua chegando, só não aparece
const solo = id => {
  const stage = $('stage')
  stage.querySelectorAll('video').forEach(v => v.classList.toggle('solo', v.dataset.id === id))
  stage.classList.toggle('has-solo', !!stage.querySelector('.solo'))
  layout()
}
const layout = () => {
  const n = $('stage').childElementCount
  $('stage').style.gridTemplateColumns = `repeat(${Math.ceil(Math.sqrt(n)) || 1}, 1fr)`
}

if (isHost) {
  // ponytail: P2P em malha, o upload do host = bitrate × pessoas; acima de ~5 pessoas trocar por um SFU (LiveKit)
  const shares = new Map() // id -> { stream, kind }: uma entrada por janela, mais a câmera
  const viewers = new Set()
  const conns = new Set() // canais de dados: por onde o foco é avisado a quem assiste
  let calls = []
  let next = 1
  let focus = null // janela em destaque para todos; null = mosaico
  const peer = new Peer(hostId, peerOpts)
  let gauge = ''
  const count = () => status(`${viewers.size} ${viewers.size === 1 ? 'pessoa' : 'pessoas'} assistindo${gauge}`, 'ok')
  const screens = () => [...shares].filter(([, s]) => s.kind === 'screen')
  // termômetro: sem número, "ficou ruim" não dá pra investigar. qualityLimitationReason diz na hora
  // se o gargalo é banda ou CPU, e a resolução mostra quando o 1080p está saindo em 540p.
  let last
  setInterval(async () => {
    const c = calls.find(c => c.metadata.kind === 'screen' && (!focus || c.metadata.id === focus))
    const report = c && (await c.peerConnection?.getStats().catch(() => null))
    let s
    report?.forEach(r => r.type === 'outbound-rtp' && r.kind === 'video' && (s = r))
    if (!s?.frameHeight) {
      if (!gauge) return
      gauge = ''
      return count()
    }
    const prev = last
    last = s
    const mbps = prev?.ssrc === s.ssrc && s.timestamp > prev.timestamp ? ((s.bytesSent - prev.bytesSent) * 8) / (s.timestamp - prev.timestamp) / 1e3 : 0
    const why = { cpu: 'CPU', bandwidth: 'banda' }[s.qualityLimitationReason]
    gauge = ` · ${s.frameWidth}×${s.frameHeight} ${Math.round(s.framesPerSecond || 0)}fps ${mbps.toFixed(1)} Mbps${why ? ` · limitado por ${why}` : ''}`
    count()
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
    for (const c of [...calls]) {
      // em destaque, a janela escolhida leva a banda toda e as outras ficam no mínimo (continuam indo, pra troca ser instantânea);
      // no mosaico, as janelas dividem o teto, senão 3 janelas gastariam 3× o que está escrito no seletor
      const parked = c.metadata.kind === 'screen' && focus && c.metadata.id !== focus
      const max =
        c.metadata.kind !== 'screen' ? 2_000_000
        : parked ? 150_000
        : focus ? bitrate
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
    count()
  }
  const drop = id => {
    shares.get(id)?.stream.getTracks().forEach(t => t.stop())
    shares.delete(id)
    calls.filter(c => c.metadata.id === id).forEach(c => c.close())
    calls = calls.filter(c => c.metadata.id !== id)
    untile(id)
    // avisa na mão: o 'close' da chamada não chega de forma confiável e o quadro ficaria congelado lá
    conns.forEach(c => c.open && c.send({ gone: id }))
    if (id === focus) setFocus(null) // a janela em destaque sumiu: todo mundo volta pro mosaico
    if (id === 'cam') {
      $('cam').srcObject = null
      $('cam').hidden = true
      $('camBtn').ariaPressed = 'false'
    }
    syncAdd()
    tune()
  }
  // botão de adicionar: aparece só enquanto há janela no ar, e mostra quantas são
  const syncAdd = () => {
    const n = screens().length
    $('screenBtn').ariaPressed = n ? 'true' : 'false'
    $('addBtn').hidden = !n
    $('addBtn').lastChild.textContent = n > 1 ? `Adicionar (${n})` : 'Adicionar janela'
  }
  const share = async kind => {
    const stream =
      kind === 'screen'
        ? await navigator.mediaDevices.getDisplayMedia({ video: screenVideo(), audio: true })
        : await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 } })
    const id = kind === 'cam' ? 'cam' : 'screen' + next++
    shares.set(id, { stream, kind })
    const track = stream.getVideoTracks()[0]
    track.contentHint = hint()
    track.onended = () => drop(id) // a pessoa fechou a janela ou clicou em "parar de compartilhar" no navegador
    if (kind === 'cam') {
      $('cam').srcObject = stream
      $('cam').hidden = false
      play($('cam'))
    } else {
      tile(id, stream, 'Clique para destacar esta janela para todos')
    }
    $(kind + 'Btn').ariaPressed = 'true'
    syncAdd()
    viewers.forEach(to => call(id, to))
    tune()
  }
  // só o apresentador decide o destaque; quem assiste recebe e obedece
  const setFocus = id => {
    focus = id
    solo(id)
    conns.forEach(c => c.open && c.send({ focus }))
    shares.forEach((_, i) => {
      const v = $('stage').querySelector(`[data-id="${i}"]`)
      if (v) v.title = i === focus ? 'Clique para voltar ao mosaico' : 'Clique para destacar esta janela para todos'
    })
    tune()
  }
  onTile = id => setFocus(focus === id ? null : id)

  const toggle = kind => {
    const mine = [...shares].filter(([, s]) => s.kind === kind)
    if (!mine.length) return share(kind)
    mine.forEach(([id]) => drop(id))
  }

  peer.on('open', count)
  peer.on('error', e => {
    if (e.type === 'peer-unavailable') return // espectador que já tinha saído; o forget() cuida do resto
    status(e.type === 'unavailable-id' ? 'Já tem alguém transmitindo nesta sala' : 'Erro: ' + e.type, 'err')
  })
  peer.on('connection', conn => {
    conns.add(conn)
    conn.on('open', () => {
      viewers.add(conn.peer)
      count()
      shares.forEach((_, id) => call(id, conn.peer))
      conn.send({ focus }) // quem chega no meio já entra no estado certo
      // mesmo motivo do lado de quem assiste: o estado do WebRTC avisa em segundos, o 'close' pode nunca vir
      const pc = conn.peerConnection
      pc.addEventListener('connectionstatechange', () => ['disconnected', 'failed', 'closed'].includes(pc.connectionState) && forget(conn))
    })
    conn.on('close', () => forget(conn))
  })
  // cancelar o seletor do navegador não é erro
  const run = p => Promise.resolve(p).catch(e => e.name !== 'NotAllowedError' && status(e.message, 'err'))
  for (const kind of ['screen', 'cam']) {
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
  $('shareUrl').value = `${publicUrl}/?room=${room}`
  $('copy').onclick = async () => {
    await navigator.clipboard.writeText($('shareUrl').value)
    $('copy').lastChild.textContent = 'Copiado!'
    setTimeout(() => ($('copy').lastChild.textContent = 'Copiar link'), 1500)
  }
} else {
  const peer = new Peer(peerOpts)
  const live = new Map() // id -> MediaStream recebido, pra saber o que limpar
  let timer, current
  let imposed = null // destaque mandado pelo apresentador: manda em todo mundo
  let mine = null // maximizar local, só vale no mosaico
  const applySolo = () => {
    solo(imposed ?? mine)
    $('stage')
      .querySelectorAll('video')
      .forEach(v => (v.title = imposed ? 'Em destaque pelo apresentador' : v.dataset.id === mine ? 'Clique para voltar ao mosaico' : 'Clique para maximizar só pra você'))
  }
  onTile = id => {
    if (imposed) return // no destaque do apresentador não tem o que escolher
    mine = mine === id ? null : id
    applySolo()
  }
  const retry = () => {
    clearTimeout(timer)
    timer = setTimeout(connect, 3000)
  }
  const blocked = () => {
    status('Não deu pra conectar em quem transmite: a rede bloqueou', 'err')
    retry()
  }
  const remove = id => {
    if (!live.has(id)) return
    live.delete(id)
    if (id === 'cam') {
      $('cam').srcObject = null
      return ($('cam').hidden = true)
    }
    untile(id)
    if (mine === id) mine = null
    applySolo()
  }
  const clear = () => {
    ;[...live.keys()].forEach(remove)
    imposed = mine = null
    applySolo()
  }
  const connect = () => {
    current?.close() // a tentativa anterior ficava aberta a cada retry: PeerConnection vazada nos dois lados
    const conn = (current = peer.connect(hostId))
    // rede bloqueada: o ICE emite 'error' (sem 'close') ou fica preso em 'checking' pra sempre, então tem prazo
    conn.on('error', blocked)
    setTimeout(() => conn === current && !conn.open && (conn.close(), blocked()), 15000)
    conn.on('data', d => {
      if (!d || typeof d !== 'object') return
      if ('gone' in d) remove(d.gone)
      if ('focus' in d) {
        imposed = d.focus
        applySolo()
      }
    })
    conn.on('open', () => {
      status('Conectado', 'ok')
      // o 'close' do PeerJS demora (ou nunca vem) quando o host cai; o estado do WebRTC avisa em segundos
      const pc = conn.peerConnection
      pc.addEventListener('connectionstatechange', () => ['disconnected', 'failed'].includes(pc.connectionState) && conn.close())
    })
    conn.on('close', () => {
      status('Aguardando')
      clear()
      retry()
    })
  }

  peer.on('open', connect)
  peer.on('error', e => (e.type === 'peer-unavailable' ? retry() : status('Erro: ' + e.type, 'err')))
  peer.on('call', c => {
    const { id, kind } = c.metadata
    c.answer()
    c.on('stream', s => {
      live.set(id, s)
      if (kind === 'cam') {
        $('cam').srcObject = s
        $('cam').hidden = false
        play($('cam'))
      } else {
        tile(id, s)
        applySolo()
      }
    })
    c.on('close', () => live.get(id) === c.remoteStream && remove(id))
    c.on('error', () => status('O vídeo não chegou: a rede bloqueou', 'err'))
  })
  status('Aguardando')
  $('go').onclick = () => openLink(`${publicUrl}/?room=${room}&host`)
}
