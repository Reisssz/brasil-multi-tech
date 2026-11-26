// Função agendada da Netlify: checa o site a cada 10 min. O relatório sai de 2 em 2h;
// fora disso o Telegram só recebe mensagem se algo cair (regra em /api/cron/status-site).
export default async function statusSite() {
  const base = process.env.URL ?? process.env.NEXT_PUBLIC_SITE_URL;
  const resposta = await fetch(`${base}/api/cron/status-site`, {
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
  });
  console.log("[status-site]", resposta.status, await resposta.text());
}

export const config = { schedule: "*/10 * * * *" };
