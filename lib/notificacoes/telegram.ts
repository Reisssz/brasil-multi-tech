import "server-only";
import crypto from "node:crypto";

export type Botao = { texto: string; url: string } | { texto: string; acao: string };
export type Teclado = Botao[][];

export function escaparHtml(texto: string) {
  return texto.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Ids (grupo ou pessoas) que recebem os avisos e podem usar os botões/comandos do bot. */
export function idsAutorizados(): string[] {
  return (process.env.TELEGRAM_CHAT_ID ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

/** Valor do header X-Telegram-Bot-Api-Secret-Token, derivado do token pra não precisar de outra variável. */
export function segredoWebhook(): string | null {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  return token ? crypto.createHash("sha256").update(`webhook:${token}`).digest("hex") : null;
}

function paraInlineKeyboard(teclado: Teclado) {
  return {
    inline_keyboard: teclado.map((linha) =>
      linha.map((b) => ("url" in b ? { text: b.texto, url: b.url } : { text: b.texto, callback_data: b.acao }))
    ),
  };
}

export async function chamarTelegram(metodo: string, payload: Record<string, unknown>): Promise<boolean> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return false;
  try {
    const resposta = await fetch(`https://api.telegram.org/bot${token}/${metodo}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (!resposta.ok) {
      console.error(`[telegram:${metodo}] falha:`, resposta.status, await resposta.text().catch(() => ""));
    }
    return resposta.ok;
  } catch (erro) {
    console.error(`[telegram:${metodo}] falha:`, erro);
    return false;
  }
}

export async function enviarMensagem(chatId: string | number, html: string, teclado?: Teclado, respostaA?: number) {
  return chamarTelegram("sendMessage", {
    chat_id: chatId,
    text: html,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(teclado ? { reply_markup: paraInlineKeyboard(teclado) } : {}),
    ...(respostaA ? { reply_parameters: { message_id: respostaA, allow_sending_without_reply: true } } : {}),
  });
}

export async function trocarBotoes(chatId: string | number, mensagemId: number, teclado: Teclado) {
  return chamarTelegram("editMessageReplyMarkup", {
    chat_id: chatId,
    message_id: mensagemId,
    reply_markup: paraInlineKeyboard(teclado),
  });
}

/** Avisa todos os destinos de TELEGRAM_CHAT_ID. Best-effort: falha só vai pro log. */
export async function notificarAdmins(html: string, teclado?: Teclado): Promise<void> {
  await Promise.all(idsAutorizados().map((chatId) => enviarMensagem(chatId, html, teclado)));
}
