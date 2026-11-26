// Teste do status no Telegram em intervalo curto (a Netlify agenda no mínimo a cada 1 minuto).
// Chama o site publicado, que é quem fala com o Telegram. Uso:
//   node --env-file=.env.local scripts/status-teste.mjs [segundos]   (padrão: 10)
const segundos = Number(process.argv[2] ?? 10);
const url = `${process.env.NEXT_PUBLIC_SITE_URL}/api/cron/status-site`;

async function disparar() {
  try {
    const resposta = await fetch(url, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });
    console.log(new Date().toLocaleTimeString("pt-BR"), resposta.status, await resposta.text());
  } catch (erro) {
    console.error(new Date().toLocaleTimeString("pt-BR"), "falha:", erro.cause?.code ?? erro.message);
  }
}

console.log(`Disparando ${url} a cada ${segundos}s — Ctrl+C para parar.`);
disparar();
setInterval(disparar, segundos * 1000);
