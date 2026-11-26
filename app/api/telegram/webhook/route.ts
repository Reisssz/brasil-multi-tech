import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  chamarTelegram,
  enviarMensagem,
  escaparHtml,
  idsAutorizados,
  segredoWebhook,
  trocarBotoes,
} from "@/lib/notificacoes/telegram";
import { buscarResumo, pedidoParaNotificacao, verificarSite } from "@/lib/notificacoes/dados";
import {
  AJUDA,
  botoesPedido,
  horaBelem,
  mensagemMudancaPedido,
  mensagemResumo,
  mensagemStatus,
  ROTULO_STATUS_PEDIDO,
  TECLADO_PAINEL,
} from "@/lib/notificacoes/mensagens";

type Usuario = { id: number; first_name?: string };
type Mensagem = { message_id: number; chat: { id: number }; from?: Usuario; text?: string };
type CallbackQuery = { id: string; from: Usuario; data?: string; message?: Mensagem };

// Transições permitidas pelos botões: de quais status cada ação pode partir.
const ACOES_PEDIDO: Record<string, { de: string[]; para: string }> = {
  prep: { de: ["paid"], para: "preparing" },
  entregue: { de: ["paid", "preparing", "shipped"], para: "delivered" },
};

function autorizado(chatId?: number, usuarioId?: number) {
  const ids = idsAutorizados();
  return ids.includes(String(chatId)) || ids.includes(String(usuarioId));
}

/** Recebe cliques nos botões e comandos (/resumo, /status...) enviados ao bot. */
export async function POST(request: Request) {
  const segredo = segredoWebhook();
  if (!segredo || request.headers.get("x-telegram-bot-api-secret-token") !== segredo) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const update = (await request.json().catch(() => null)) as { message?: Mensagem; callback_query?: CallbackQuery } | null;

  try {
    if (update?.callback_query) await tratarBotao(update.callback_query);
    else if (update?.message?.text) await tratarComando(update.message);
  } catch (erro) {
    console.error("[telegram:webhook] falha ao processar update:", erro);
  }

  // Sempre 200: senão o Telegram fica reenviando o mesmo update.
  return NextResponse.json({ ok: true });
}

async function tratarBotao(cb: CallbackQuery) {
  const responder = (texto: string, alerta = false) =>
    chamarTelegram("answerCallbackQuery", { callback_query_id: cb.id, text: texto, show_alert: alerta });

  if (!cb.message || !autorizado(cb.message.chat.id, cb.from.id)) {
    await responder("Você não tem permissão para esta ação.", true);
    return;
  }

  const [tipo, acao, pedidoId] = (cb.data ?? "").split(":");
  const regra = ACOES_PEDIDO[acao];
  if (tipo !== "ped" || !regra || !pedidoId) {
    await responder("Ação desconhecida.");
    return;
  }

  const supabase = createAdminClient();
  const { data: atualizado } = await supabase
    .from("orders")
    .update({ status: regra.para, updated_at: new Date().toISOString() })
    .eq("id", pedidoId)
    .in("status", regra.de)
    .select("id, status, total, metodo_pagamento, items, endereco_entrega")
    .maybeSingle();

  if (!atualizado) {
    const { data: atual } = await supabase
      .from("orders")
      .select("id, status, total, metodo_pagamento, items, endereco_entrega")
      .eq("id", pedidoId)
      .maybeSingle();
    if (!atual) {
      await responder("Pedido não encontrado.", true);
      return;
    }
    await trocarBotoes(cb.message.chat.id, cb.message.message_id, botoesPedido(pedidoParaNotificacao(atual)));
    await responder(`Este pedido já está como "${ROTULO_STATUS_PEDIDO[atual.status] ?? atual.status}".`, true);
    return;
  }

  revalidatePath(`/admin/pedidos/${pedidoId}`);
  revalidatePath("/admin/pedidos");

  const quem = cb.from.first_name ?? "admin";
  await Promise.all([
    responder(`✅ Pedido marcado como ${ROTULO_STATUS_PEDIDO[regra.para]}`),
    trocarBotoes(cb.message.chat.id, cb.message.message_id, botoesPedido(pedidoParaNotificacao(atualizado))),
    enviarMensagem(cb.message.chat.id, mensagemMudancaPedido(pedidoId, regra.para, quem), undefined, cb.message.message_id),
  ]);
}

async function tratarComando(mensagem: Mensagem) {
  const chatId = mensagem.chat.id;
  const comando = (mensagem.text ?? "").trim().split(/\s+/)[0].split("@")[0].toLowerCase();
  if (!comando.startsWith("/")) return;

  if (!autorizado(chatId, mensagem.from?.id)) {
    // Mostra o id pra facilitar incluir um novo admin em TELEGRAM_CHAT_ID.
    await enviarMensagem(
      chatId,
      `Este bot é exclusivo da equipe Brasil Multi Tech.\nSeu id: <code>${chatId}</code> — envie para o administrador do site liberar o acesso.`
    );
    return;
  }

  if (comando === "/resumo") {
    await enviarMensagem(chatId, mensagemResumo(await buscarResumo()), TECLADO_PAINEL);
  } else if (comando === "/status") {
    await enviarMensagem(chatId, mensagemStatus(await verificarSite(), null), TECLADO_PAINEL);
  } else if (comando === "/pendentes") {
    await enviarPendentes(chatId);
  } else {
    await enviarMensagem(chatId, AJUDA, TECLADO_PAINEL);
  }
}

async function enviarPendentes(chatId: number) {
  const { data } = await createAdminClient()
    .from("orders")
    .select("id, status, total, metodo_pagamento, items, endereco_entrega, created_at")
    .in("status", ["paid", "preparing"])
    .order("created_at", { ascending: true })
    .limit(5);

  const pedidos = data ?? [];
  if (pedidos.length === 0) {
    await enviarMensagem(chatId, `🟡 <b>BRASIL MULTI TECH</b>\n\n🎉 Nenhum pedido pago aguardando saída. Tudo em dia!\n🕒 ${horaBelem()}`);
    return;
  }

  await enviarMensagem(chatId, `🟡 <b>BRASIL MULTI TECH</b>\n\n📌 <b>${pedidos.length} pedido(s) para separar/enviar</b> — do mais antigo ao mais novo:`);
  for (const pedido of pedidos) {
    const p = pedidoParaNotificacao(pedido);
    const itens = p.itens.map((i) => `${i.quantidade}x ${escaparHtml(i.nome)}`).join(", ");
    await enviarMensagem(
      chatId,
      [
        `<code>#${p.id.slice(0, 8).toUpperCase()}</code>  ·  <b>${ROTULO_STATUS_PEDIDO[p.status]}</b>`,
        itens,
        `${p.retirada ? "🏬 Retirada na loja" : "🚚 Envio"}  ·  👤 ${escaparHtml(p.clienteNome ?? "Cliente")}`,
        `<i>Pedido de ${horaBelem(new Date(pedido.created_at))}</i>`,
      ].join("\n"),
      botoesPedido(p)
    );
  }
}
