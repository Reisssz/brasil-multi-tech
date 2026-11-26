import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { escaparHtml, notificarAdmins } from "@/lib/notificacoes/telegram";

/** Checa a página inicial e o banco e manda o resultado no Telegram (chamado pelo agendador). */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return NextResponse.json({ error: "unauthorized", motivo: "CRON_SECRET não configurada no servidor" }, { status: 401 });
  }
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized", motivo: "chave diferente da configurada no servidor" }, { status: 401 });
  }

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL!;

  let inicio = Date.now();
  let paginaOk = false;
  let pagina: string;
  try {
    const resposta = await fetch(siteUrl, { cache: "no-store", signal: AbortSignal.timeout(10000) });
    paginaOk = resposta.ok;
    pagina = `${resposta.status} em ${Date.now() - inicio} ms`;
  } catch {
    pagina = `sem resposta após ${Date.now() - inicio} ms`;
  }

  inicio = Date.now();
  const { error: erroBanco } = await createAdminClient().from("products").select("id", { head: true, count: "exact" }).limit(1);
  const bancoOk = !erroBanco;
  const banco = bancoOk ? `ok em ${Date.now() - inicio} ms` : `erro: ${escaparHtml(erroBanco.message)}`;

  const tudoOk = paginaOk && bancoOk;
  const horario = new Date().toLocaleString("pt-BR", { timeZone: "America/Belem", dateStyle: "short", timeStyle: "medium" });

  await notificarAdmins(
    [
      `${tudoOk ? "✅ <b>Site no ar</b>" : "🚨 <b>Problema no site</b>"} — ${horario}`,
      `Página inicial: ${pagina}`,
      `Banco de dados: ${banco}`,
    ].join("\n")
  );

  return NextResponse.json({ paginaOk, bancoOk });
}
