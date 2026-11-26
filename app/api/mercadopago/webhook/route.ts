import { NextRequest, NextResponse } from "next/server";
import crypto from "node:crypto";
import { mpPayment } from "@/lib/mercadopago/client";
import { createAdminClient } from "@/lib/supabase/admin";
import { enviarEmailPedidoConfirmado } from "@/lib/email/pedido-confirmado";
import { escaparHtml, notificarAdmins } from "@/lib/notificacoes/telegram";
import { formatBRL } from "@/lib/pricing";

/**
 * Confirma pagamentos de verdade. O Mercado Pago chama esta URL sempre que
 * um pagamento muda de status — NUNCA confie no redirect do navegador
 * (back_urls) para liberar o pedido, só este webhook com assinatura
 * validada e o status lido direto da API do Mercado Pago.
 */
export async function POST(request: NextRequest) {
  const bodyTexto = await request.text();
  let bodyJson: { data?: { id?: string }; id?: string; resource?: string; topic?: string } | null = null;
  try {
    bodyJson = bodyTexto ? JSON.parse(bodyTexto) : null;
  } catch {
    bodyJson = null;
  }

  // O Mercado Pago manda o id do pagamento de formas diferentes dependendo
  // de qual "evento" foi marcado na configuração do webhook:
  // - formato novo (data.id): { data: { id: "..." } } ou ?data.id=... na URL
  // - formato legado (o que "Pagamentos (legacy)" realmente envia):
  //   { topic: "payment", resource: "<id ou URL do pagamento>" }
  //   o "resource" às vezes vem como só o número, às vezes como URL
  //   completa (.../v1/payments/123) — pegamos sempre o último segmento
  //   numérico, cobre os dois casos.
  function extrairIdDoResource(resource: string | undefined): string | null {
    if (!resource) return null;
    const numeros = resource.match(/\d+/g);
    return numeros ? numeros[numeros.length - 1] : null;
  }

  // O Mercado Pago manda notificações "merchant_order" além das de
  // "payment" para o mesmo evento — elas não carregam data.id nem uma
  // assinatura no mesmo formato, e não são usadas por este webhook (só
  // confiamos no status lido direto da API via o id de PAGAMENTO). Sem
  // esse corte, toda venda gerava um "data.id ausente" de ERROR no log
  // que não indicava problema nenhum, só ruído.
  if (bodyJson?.topic === "merchant_order") {
    return NextResponse.json({ received: true, aviso: "notificação merchant_order ignorada (não usada)" });
  }

  const dataId =
    request.nextUrl.searchParams.get("data.id") ??
    bodyJson?.data?.id ??
    bodyJson?.id ??
    (bodyJson?.topic === "payment" ? extrairIdDoResource(bodyJson.resource) : null) ??
    null;

  const xSignature = request.headers.get("x-signature") ?? "";
  const xRequestId = request.headers.get("x-request-id") ?? "";

  if (!dataId) {
    console.error("[mercadopago:webhook] data.id ausente. Corpo recebido:", bodyTexto);
    return NextResponse.json({ error: "data.id ausente" }, { status: 400 });
  }

  if (!validarAssinatura(xSignature, xRequestId, dataId)) {
    console.error(
      "[mercadopago:webhook] assinatura inválida. dataId:",
      dataId,
      "x-signature:",
      xSignature,
      "x-request-id:",
      xRequestId
    );
    return NextResponse.json({ error: "assinatura inválida" }, { status: 401 });
  }

  let pagamento;
  try {
    pagamento = await mpPayment.get({ id: dataId });
  } catch (erro) {
    // Acontece sempre que o id não existe de verdade — é exatamente o caso
    // do botão "Simular notificação" do painel do Mercado Pago, que manda
    // um id fictício (ex: "123456"). Não é uma falha real: respondemos 200
    // para o Mercado Pago não ficar retentando, só não há nada a processar.
    console.warn("[mercadopago:webhook] pagamento não encontrado na API (provável teste/simulação):", dataId, erro);
    return NextResponse.json({ received: true, aviso: "pagamento não encontrado — provável simulação" });
  }

  const orderId = pagamento.external_reference;
  if (!orderId) {
    return NextResponse.json({ received: true });
  }

  const supabase = createAdminClient();

  await supabase.from("payments").upsert(
    {
      order_id: orderId,
      mp_payment_id: String(pagamento.id),
      mp_status: pagamento.status ?? null,
      mp_status_detail: pagamento.status_detail ?? null,
      metodo: pagamento.payment_type_id ?? null,
      valor: pagamento.transaction_amount ?? 0,
      raw_payload: pagamento as unknown as Record<string, unknown>,
    },
    { onConflict: "mp_payment_id" }
  );

  const statusPedido = mapearStatusPedido(pagamento.status);
  if (statusPedido) {
    // total e parcelas são atualizados aqui com o valor e o número de
    // parcelas REAIS que o Mercado Pago processou — no cartão, o site não
    // calcula juros (não temos acesso à taxa de cada emissor), então é só
    // aqui, com o dado que vem direto da API de pagamentos, que o pedido
    // fica alinhado com o que o cliente realmente pagou.
    const camposAtualizacao = {
      status: statusPedido,
      ...(pagamento.transaction_amount != null ? { total: pagamento.transaction_amount } : {}),
      ...(pagamento.installments != null ? { parcelas: pagamento.installments } : {}),
    };

    if (statusPedido !== "paid") {
      await supabase.from("orders").update(camposAtualizacao).eq("id", orderId);
      return NextResponse.json({ received: true });
    }

    // Atualização condicional (UPDATE ... WHERE status <> 'paid') em vez de
    // ler o status antes e decidir depois: ler-e-decidir tem race condition
    // — se dois webhooks (reenvio do Mercado Pago) chegam quase juntos,
    // ambos podem ler "pending" antes que qualquer um grave "paid", e os
    // dois baixariam estoque. Com o filtro no próprio UPDATE, só a chamada
    // que efetivamente conseguir mudar o status de "não pago" pra "paid"
    // recebe a linha de volta — só ela baixa estoque e manda e-mail.
    const { data: pedidoAtualizado } = await supabase
      .from("orders")
      .update(camposAtualizacao)
      .eq("id", orderId)
      .neq("status", "paid")
      .select("user_id, items, endereco_entrega")
      .maybeSingle();

    if (pedidoAtualizado) {
      const itens = (pedidoAtualizado.items ?? []) as Array<{
        variantId: string;
        quantidade: number;
        nome: string;
        cor?: string | null;
      }>;
      for (const item of itens) {
        await supabase.rpc("decrement_stock", { p_variant_id: item.variantId, p_qty: item.quantidade });
      }

      await supabase.from("activity_logs").insert({
        user_id: pedidoAtualizado.user_id ?? null,
        event_type: "order_paid",
        metadata: { pedidoId: orderId, valor: pagamento.transaction_amount },
      });

      const entrega = pedidoAtualizado.endereco_entrega as {
        nome?: string;
        telefone?: string;
        frete_nome?: string;
        retirada_loja?: boolean;
      } | null;
      await notificarAdmins(
        [
          `🛒 <b>Novo pedido pago #${orderId.slice(0, 8)}</b>`,
          `Total: <b>${formatBRL(Math.round((pagamento.transaction_amount ?? 0) * 100))}</b>`,
          ...itens.map((item) => `• ${item.quantidade}x ${escaparHtml(item.nome)}${item.cor ? ` (${escaparHtml(item.cor)})` : ""}`),
          `Entrega: ${entrega?.retirada_loja ? "<b>Retirada na loja</b>" : escaparHtml(entrega?.frete_nome ?? "—")}`,
          `Cliente: ${escaparHtml(entrega?.nome ?? "—")}${entrega?.telefone ? ` · ${escaparHtml(entrega.telefone)}` : ""}`,
          `<a href="${process.env.NEXT_PUBLIC_SITE_URL}/admin/pedidos/${orderId}">Abrir no painel</a>`,
        ].join("\n")
      );

      // E-mail de confirmação com o número do pedido e botão de rastreio.
      // Best-effort: uma falha aqui não pode derrubar o webhook, o pedido
      // já foi confirmado de verdade no banco.
      if (pedidoAtualizado.user_id) {
        const { data: usuario } = await supabase.auth.admin.getUserById(pedidoAtualizado.user_id);
        const enderecoEntrega = pedidoAtualizado.endereco_entrega as { nome?: string } | null;
        if (usuario?.user?.email) {
          await enviarEmailPedidoConfirmado({
            paraEmail: usuario.user.email,
            nomeCliente: enderecoEntrega?.nome ?? "cliente",
            pedidoId: orderId,
            itens,
            totalCents: Math.round((pagamento.transaction_amount ?? 0) * 100),
          });
        }
      }
    }
  }

  return NextResponse.json({ received: true });
}

function mapearStatusPedido(statusMp: string | undefined): "paid" | "cancelled" | "refunded" | null {
  switch (statusMp) {
    case "approved":
      return "paid";
    case "rejected":
    case "cancelled":
      return "cancelled";
    case "refunded":
    case "charged_back":
      return "refunded";
    default:
      return null;
  }
}

function validarAssinatura(xSignature: string, xRequestId: string, dataId: string): boolean {
  const secret = process.env.MERCADOPAGO_WEBHOOK_SECRET;
  if (!secret) {
    console.warn("[mercadopago:webhook] MERCADOPAGO_WEBHOOK_SECRET não configurado — pulando validação.");
    return true;
  }

  const partes = Object.fromEntries(
    xSignature.split(",").map((parte) => {
      const [chave, valor] = parte.split("=");
      return [chave?.trim(), valor?.trim()];
    })
  );

  const ts = partes.ts;
  const hashRecebido = partes.v1;
  if (!ts || !hashRecebido) return false;

  const manifest = `id:${dataId.toLowerCase()};request-id:${xRequestId};ts:${ts};`;
  const hashCalculado = crypto.createHmac("sha256", secret).update(manifest).digest("hex");

  return crypto.timingSafeEqual(Buffer.from(hashCalculado), Buffer.from(hashRecebido));
}