import { NextResponse } from "next/server";
import { notificarAdmins } from "@/lib/notificacoes/telegram";
import { buscarResumo, verificarSite } from "@/lib/notificacoes/dados";
import { mensagemStatus, TECLADO_PAINEL } from "@/lib/notificacoes/mensagens";

/**
 * Chamado a cada 10 min pelo agendador. Manda o relatório completo nas horas
 * pares (horário de Belém) e, fora disso, só avisa se algo estiver fora do ar.
 * `?modo=resumo` força o relatório (usado no teste).
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) {
    return NextResponse.json({ error: "unauthorized", motivo: "CRON_SECRET não configurada no servidor" }, { status: 401 });
  }
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized", motivo: "chave diferente da configurada no servidor" }, { status: 401 });
  }

  const [hora, minuto] = new Date()
    .toLocaleTimeString("en-GB", { timeZone: "America/Belem", hour: "2-digit", minute: "2-digit" })
    .split(":")
    .map(Number);
  const horaDoRelatorio = hora % 2 === 0 && minuto < 10;
  const relatorio = new URL(request.url).searchParams.get("modo") === "resumo" || horaDoRelatorio;

  const status = await verificarSite();
  const problema = !status.paginaOk || !status.bancoOk;

  if (relatorio || problema) {
    const resumo = relatorio ? await buscarResumo().catch(() => null) : null;
    await notificarAdmins(mensagemStatus(status, resumo), TECLADO_PAINEL);
  }

  return NextResponse.json({ paginaOk: status.paginaOk, bancoOk: status.bancoOk, enviado: relatorio || problema });
}
