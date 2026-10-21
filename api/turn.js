// Credenciais TURN temporárias (Cloudflare Realtime, 1 TB/mês grátis) para quem não consegue conexão direta.
// ponytail: endpoint aberto, qualquer um pode pegar credenciais e gastar a cota; exigir login do Discord se virar problema
export async function GET() {
  const { TURN_KEY_ID, TURN_KEY_API_TOKEN } = process.env
  const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: 86400 }),
  })
  if (!r.ok) return new Response(`TURN indisponível (${r.status})`, { status: 502 })
  const { iceServers } = await r.json()
  // porta 53 é bloqueada pelos navegadores e só atrasa a conexão
  for (const s of iceServers) s.urls = [s.urls].flat().filter(u => !/:53(\?|$)/.test(u))
  return Response.json(iceServers, { headers: { 'Cache-Control': 'no-store' } })
}
