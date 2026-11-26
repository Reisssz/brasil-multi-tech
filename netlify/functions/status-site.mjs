// Função agendada da Netlify: dispara o status do site no Telegram a cada 5 minutos.
export default async function statusSite() {
  const base = process.env.URL ?? process.env.NEXT_PUBLIC_SITE_URL;
  const resposta = await fetch(`${base}/api/cron/status-site`, {
    headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
  });
  console.log("[status-site]", resposta.status, await resposta.text());
}

export const config = { schedule: "*/5 * * * *" };
