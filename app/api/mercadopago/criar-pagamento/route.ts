import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { mpPreference } from "@/lib/mercadopago/client";
import { CartItem } from "@/lib/types";
import { formatBRL } from "@/lib/pricing";
import { getConfiguracaoParcelamento } from "@/lib/data/pricing-settings";
import { cotarFreteDoCarrinho, FRETE_FIXO_ID, SERVICO_ETIQUETA_FRETE_FIXO } from "@/lib/shipping/cotacao";
import type { ItemParaFrete } from "@/lib/melhor-envio/client";
import { escaparHtml, notificarAdmins } from "@/lib/notificacoes/telegram";

interface CriarPagamentoBody {
  items: CartItem[];
  paymentMethod: "pix" | "boleto" | "cartao";
  customerName: string;
  cpf: string;
  phone: string;
  address?: { cep: string; street: string; numero: string; complemento?: string; city: string; state: string };
  // Só o servicoId é aproveitado: nome, prazo e valor vêm da cotação refeita no servidor.
  frete?: { servicoId: number };
  retiradaNaLoja?: boolean;
}

type VarianteBanco = {
  id: string;
  color: string | null;
  storage_gb: number | null;
  price_cents: number;
  stock: number;
  photos: string[];
  product_id: string;
  products: { name: string } | null;
};

/**
 * Busca produto/variante e preço DIRETO NO BANCO — nunca confiamos em preço
 * que o navegador manda. Se alguém adulterar a requisição pra tentar pagar
 * menos, o valor cobrado continua sendo o real, lido aqui.
 */
const REGEX_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolverItens(supabase: ReturnType<typeof createAdminClient>, items: CartItem[]) {
  const variantIds = items.map((i) => i.variantId);

  const idsInvalidos = variantIds.filter((id) => !REGEX_UUID.test(id));
  if (idsInvalidos.length > 0) {
    // Item de carrinho salvo no navegador de antes da migração do catálogo
    // pro banco — sem essa checagem a query quebra com erro de SQL cru.
    console.warn("[mercadopago:criar-pagamento] itens com id inválido (carrinho desatualizado):", idsInvalidos);
    return "carrinho_desatualizado" as const;
  }

  const { data, error } = await supabase
    .from("product_variants")
    .select("id, color, storage_gb, price_cents, stock, photos, product_id, products ( name )")
    .in("id", variantIds);

  if (error) {
    console.error("[mercadopago:criar-pagamento] falha ao buscar variantes:", error.message);
    return null;
  }
  return data as unknown as VarianteBanco[];
}

/**
 * Cria o pedido em `orders` (Supabase) e a preferência de pagamento no
 * Mercado Pago. Preço e disponibilidade são sempre lidos do banco no
 * momento da compra — o snapshot vai pra `orders.items` (jsonb) pra manter
 * histórico do que foi comprado mesmo se o produto mudar depois.
 */
export async function POST(request: NextRequest) {
  const body = (await request.json().catch(() => null)) as CriarPagamentoBody | null;

  if (!body?.items?.length || !body.customerName || (body.retiradaNaLoja !== true && !body.address?.cep)) {
    return NextResponse.json({ error: "Dados incompletos." }, { status: 400 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "É preciso estar logado para finalizar a compra." }, { status: 401 });
  }

  const adminClient = createAdminClient();
  const variantes = await resolverItens(adminClient, body.items);

  if (variantes === "carrinho_desatualizado") {
    return NextResponse.json(
      { error: "Seu carrinho tem um item desatualizado. Remova-o e adicione o produto novamente." },
      { status: 409 }
    );
  }

  if (!variantes) {
    return NextResponse.json({ error: "Não foi possível verificar os produtos do carrinho." }, { status: 502 });
  }

  const itensResolvidos = body.items.map((item) => ({
    item,
    variante: variantes.find((v) => v.id === item.variantId),
  }));

  if (itensResolvidos.some(({ variante }) => !variante)) {
    return NextResponse.json(
      { error: "Um ou mais itens do carrinho não existem mais. Atualize seu carrinho e tente de novo." },
      { status: 400 }
    );
  }

  const semEstoque = itensResolvidos.find(({ variante, item }) => variante!.stock < item.quantity);
  if (semEstoque) {
    return NextResponse.json(
      {
        error: `"${semEstoque.variante!.products?.name}" não tem mais estoque suficiente (disponível: ${semEstoque.variante!.stock}). Ajuste a quantidade no carrinho.`,
      },
      { status: 409 }
    );
  }

  const subtotalCents = itensResolvidos.reduce(
    (soma, { variante, item }) => soma + variante!.price_cents * item.quantity,
    0
  );
  const retiradaNaLoja = body.retiradaNaLoja === true;
  let freteCents = 0;
  let freteNome = "Retirada na loja";
  let medidas: ItemParaFrete[] | null = null;
  let dadosEntrega: Record<string, unknown> = { retirada_loja: true, frete_nome: freteNome, frete_cents: 0 };

  if (!retiradaNaLoja) {
    // O frete é recotado aqui (fixo por região ou Melhor Envio) e o cliente só escolhe
    // entre as opções devolvidas — o valor enviado pelo navegador nunca é usado.
    if (typeof body.frete?.servicoId !== "number") {
      return NextResponse.json({ error: "Escolha uma opção de frete para continuar." }, { status: 400 });
    }

    const cotacao = await cotarFreteDoCarrinho(body.address!.cep, body.items);
    if (!cotacao.ok) {
      return NextResponse.json({ error: cotacao.error }, { status: cotacao.status });
    }

    const freteEscolhido = cotacao.opcoes.find((o) => o.id === body.frete!.servicoId);
    if (!freteEscolhido) {
      return NextResponse.json(
        { error: "A opção de frete escolhida não está mais disponível. Volte à entrega e calcule o frete novamente." },
        { status: 409 }
      );
    }

    freteCents = freteEscolhido.precoComDescontoCents;
    freteNome = freteEscolhido.fixo ? freteEscolhido.nome : `${freteEscolhido.transportadora} — ${freteEscolhido.nome}`;
    medidas = cotacao.itens;
    dadosEntrega = {
      ...body.address,
      frete_nome: freteNome,
      frete_servico_id: freteEscolhido.id === FRETE_FIXO_ID ? SERVICO_ETIQUETA_FRETE_FIXO : freteEscolhido.id,
      frete_prazo_dias: freteEscolhido.prazoDias,
      frete_fixo: Boolean(freteEscolhido.fixo),
      frete_cents: freteCents,
    };
  }

  // A preferência usa o valor-base dos itens e do frete; as condições de
  // parcelas e juros são aplicadas pelo Mercado Pago conforme a conta.
  // O webhook substitui parcelas=1 pelo número efetivamente pago.
  const totalCents = subtotalCents + freteCents;
  const parcelas = 1;

  const itemsSnapshot = itensResolvidos.map(({ item, variante }, indice) => ({
    productId: variante!.product_id,
    variantId: item.variantId,
    nome: variante!.products?.name ?? "Produto",
    cor: variante!.color,
    armazenamento: variante!.storage_gb,
    quantidade: item.quantity,
    precoUnitarioCents: variante!.price_cents,
    imagem: variante!.photos?.[0] ?? null,
    // Mesmas medidas da cotação, para a etiqueta sair com o valor cotado.
    ...(medidas
      ? {
          larguraCm: medidas[indice].larguraCm,
          alturaCm: medidas[indice].alturaCm,
          comprimentoCm: medidas[indice].comprimentoCm,
          pesoKg: medidas[indice].pesoKg,
        }
      : {}),
  }));

  const { data: pedido, error: erroPedido } = await supabase
    .from("orders")
    .insert({
      user_id: user.id,
      status: "pending",
      subtotal: subtotalCents / 100,
      desconto: (subtotalCents + freteCents - totalCents > 0 ? subtotalCents + freteCents - totalCents : 0) / 100,
      total: totalCents / 100,
      parcelas,
      metodo_pagamento: body.paymentMethod,
      items: itemsSnapshot,
      endereco_entrega: {
        ...dadosEntrega,
        nome: body.customerName,
        documento: body.cpf,
        telefone: body.phone,
      },
    })
    .select("id")
    .single();

  if (erroPedido || !pedido) {
    console.error("[mercadopago:criar-pagamento] falha ao criar pedido:", erroPedido?.message);
    return NextResponse.json({ error: "Não foi possível criar o pedido." }, { status: 500 });
  }

  await supabase.from("activity_logs").insert({
    user_id: user.id,
    event_type: "order_created",
    metadata: { pedidoId: pedido.id, totalCents },
  });

  const rotuloPagamento = { pix: "Pix", boleto: "Boleto", cartao: "Cartão" }[body.paymentMethod] ?? body.paymentMethod;
  await notificarAdmins(
    [
      `🧾 <b>Novo pedido #${pedido.id.slice(0, 8)}</b> — aguardando pagamento`,
      `Total: <b>${formatBRL(totalCents)}</b> · ${escaparHtml(rotuloPagamento)}`,
      ...itemsSnapshot.map((item) => `• ${item.quantidade}x ${escaparHtml(item.nome)}${item.cor ? ` (${escaparHtml(item.cor)})` : ""}`),
      `Entrega: ${retiradaNaLoja ? "<b>Retirada na loja</b>" : escaparHtml(freteNome)}`,
      `Cliente: ${escaparHtml(body.customerName)}${body.phone ? ` · ${escaparHtml(body.phone)}` : ""}`,
      `<a href="${process.env.NEXT_PUBLIC_SITE_URL}/admin/pedidos/${pedido.id}">Abrir no painel</a>`,
    ].join("\n")
  );

  const siteUrl = process.env.NEXT_PUBLIC_SITE_URL!;
  const accessToken = process.env.MERCADOPAGO_ACCESS_TOKEN ?? "";
  const credentialMode = accessToken.startsWith("APP_USR-")
    ? "production"
    : accessToken.startsWith("TEST-")
      ? "test"
      : "unknown";

  const { maxParcelasComJuros } = await getConfiguracaoParcelamento();

  const preferencia = await mpPreference.create({
    body: {
      items: [
        ...itemsSnapshot.map((item) => ({
          id: item.variantId,
          title: `${item.nome}${item.cor ? ` — ${item.cor}` : ""}`,
          quantity: item.quantidade,
          unit_price: item.precoUnitarioCents / 100,
          currency_id: "BRL",
        })),
        ...(freteCents > 0
          ? [
              {
                id: "frete",
                title: `Frete — ${freteNome}`,
                quantity: 1,
                unit_price: freteCents / 100,
                currency_id: "BRL",
              },
            ]
          : []),
      ],
      payer: {
        email: user.email,
        name: body.customerName.split(" ")[0],
        surname: body.customerName.split(" ").slice(1).join(" ") || body.customerName.split(" ")[0],
        identification: {
          type: "CPF",
          number: body.cpf.replace(/\D/g, ""),
        },
      },
      external_reference: pedido.id,
      back_urls: {
        success: `${siteUrl}/pedido/confirmacao?id=${pedido.id}`,
        pending: `${siteUrl}/pedido/confirmacao?id=${pedido.id}&status=pending`,
        failure: `${siteUrl}/checkout?erro=pagamento_recusado`,
      },
      auto_return: "approved",
      notification_url: `${siteUrl}/api/mercadopago/webhook`,
      statement_descriptor: "BRASILMULTITECH",
      payment_methods: {
        installments: maxParcelasComJuros,
        excluded_payment_types: [],
        excluded_payment_methods: [],
      },
    },
  });

  if (!preferencia.id) {
    console.error("[mercadopago:checkout-pro] criação de preferência sem ID", {
      orderId: pedido.id,
    });
    return NextResponse.json({ error: "Não foi possível criar a preferência de pagamento." }, { status: 502 });
  }

  console.info("[mercadopago:checkout-pro] preferência criada", {
    id: preferencia.id,
    collectorId: preferencia.collector_id ?? null,
    clientId: preferencia.client_id ?? null,
    siteId: preferencia.site_id ?? null,
    credentialMode,
    paymentMethods: preferencia.payment_methods ?? null,
    purpose: preferencia.purpose ?? null,
    total: totalCents / 100,
    currencyId: "BRL",
  });

  try {
    const preferenciaSalva = await mpPreference.get({ preferenceId: preferencia.id });
    console.info("[mercadopago:checkout-pro] preferência conferida via GET", {
      id: preferenciaSalva.id,
      collectorId: preferenciaSalva.collector_id ?? null,
      clientId: preferenciaSalva.client_id ?? null,
      siteId: preferenciaSalva.site_id ?? null,
      credentialMode,
      paymentMethods: preferenciaSalva.payment_methods ?? null,
      purpose: preferenciaSalva.purpose ?? null,
      total: preferenciaSalva.items?.reduce((total, item) => total + (item.unit_price ?? 0) * (item.quantity ?? 0), 0),
      items: preferenciaSalva.items?.map((item) => ({
        unit_price: item.unit_price,
        currency_id: item.currency_id,
        quantity: item.quantity,
      })),
    });
  } catch (erroAuditoria) {
    console.warn("[mercadopago:checkout-pro] não foi possível consultar a preferência via GET", {
      id: preferencia.id,
      errorName: erroAuditoria instanceof Error ? erroAuditoria.name : "unknown",
    });
  }

  // Update via client admin: não há policy de UPDATE para "dono do pedido" em
  // orders (só para admin), de propósito — mp_preference_id é campo de
  // sistema, não algo que o comprador deveria poder escrever diretamente.
  await adminClient.from("orders").update({ mp_preference_id: preferencia.id }).eq("id", pedido.id);


  // NUNCA decida sandbox vs produção por NODE_ENV — em ambiente serverless
  // (Netlify Functions) essa variável nem sempre vem "production" em
  // runtime, mesmo estando de fato em produção. O que importa de verdade é
  // qual credencial está sendo usada: com token de produção (APP_USR-...),
  // o link tem que ser o de produção; com token de teste (TEST-...), o de
  // sandbox. Usar o link errado é exatamente o que deixa o botão de pagar
  // sem habilitar na tela do Mercado Pago.
  const usandoCredencialDeTeste = process.env.MERCADOPAGO_ACCESS_TOKEN?.startsWith("TEST-");
  const initPoint = usandoCredencialDeTeste ? preferencia.sandbox_init_point : preferencia.init_point;

  return NextResponse.json({
    orderId: pedido.id,
    initPoint,
    totalFormatado: formatBRL(totalCents),
  });
}