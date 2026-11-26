// Teste do bot no site publicado (a rede local bloqueia o Telegram; quem envia é a Netlify).
// 1) liga os botões/comandos do bot; 2) manda o relatório de status a cada N segundos.
// Uso: node --env-file=.env.local scripts/status-teste.mjs [segundos]   (padrão: 10)
const segundos = Number(process.argv[2] ?? 10);
const base = process.env.NEXT_PUBLIC_SITE_URL;
const headers = { authorization: `Bearer ${process.env.CRON_SECRET}` };
const hora = () => new Date().toLocaleTimeString("pt-BR");

try {
  const resposta = await fetch(`${base}/api/telegram/configurar`, { headers });
  console.log(hora(), "configurar bot:", resposta.status, await resposta.text());
} catch (erro) {
  console.error(hora(), "configurar bot falhou:", erro.cause?.code ?? erro.message);
}

async function disparar() {
  try {
    const resposta = await fetch(`${base}/api/cron/status-site?modo=resumo`, { headers });
    console.log(hora(), "status:", resposta.status, await resposta.text());
  } catch (erro) {
    console.error(hora(), "status falhou:", erro.cause?.code ?? erro.message);
  }
}

console.log(`Disparando o status a cada ${segundos}s — Ctrl+C para parar.`);
disparar();
setInterval(disparar, segundos * 1000);
