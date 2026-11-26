import "server-only";

export function escaparHtml(texto: string) {
  return texto.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Avisa a equipe no Telegram (grátis, push no celular). TELEGRAM_CHAT_ID aceita
 * vários ids separados por vírgula — um grupo com todos os admins ou cada admin.
 * Best-effort: sem configuração ou com falha, só registra no log.
 */
export async function notificarAdmins(mensagemHtml: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatIds = (process.env.TELEGRAM_CHAT_ID ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (!token || chatIds.length === 0) return;

  await Promise.all(
    chatIds.map(async (chatId) => {
      try {
        const resposta = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text: mensagemHtml, parse_mode: "HTML", disable_web_page_preview: true }),
          signal: AbortSignal.timeout(5000),
        });
        if (!resposta.ok) {
          console.error("[notificacoes:telegram] falha ao enviar:", resposta.status, await resposta.text().catch(() => ""));
        }
      } catch (erro) {
        console.error("[notificacoes:telegram] falha ao enviar:", erro);
      }
    })
  );
}
