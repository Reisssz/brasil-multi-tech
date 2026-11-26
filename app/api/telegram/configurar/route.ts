import { NextResponse } from "next/server";
import { chamarTelegram, segredoWebhook } from "@/lib/notificacoes/telegram";

/** Liga o webhook do bot (botões e comandos) e o menu de comandos. Rodar uma vez após o deploy. */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const segredo = segredoWebhook();
  if (!segredo) return NextResponse.json({ error: "TELEGRAM_BOT_TOKEN não configurado" }, { status: 500 });

  const webhook = await chamarTelegram("setWebhook", {
    url: `${process.env.NEXT_PUBLIC_SITE_URL}/api/telegram/webhook`,
    secret_token: segredo,
    allowed_updates: ["message", "callback_query"],
  });
  const comandos = await chamarTelegram("setMyCommands", {
    commands: [
      { command: "resumo", description: "Pedidos, faturamento e pendências de hoje" },
      { command: "pendentes", description: "Pedidos pagos que ainda precisam sair" },
      { command: "status", description: "Testar o site agora" },
      { command: "ajuda", description: "Lista de comandos" },
    ],
  });

  return NextResponse.json({ webhook, comandos });
}
