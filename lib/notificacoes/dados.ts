import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { escaparHtml } from "./telegram";
import type { PedidoNotificacao, Resumo, ResultadoStatus } from "./mensagens";

function inicioDoDiaBelem() {
  const dia = new Date().toLocaleDateString("en-CA", { timeZone: "America/Belem" });
  // Belém não tem horário de verão: o fuso é sempre -03:00.
  return `${dia}T00:00:00-03:00`;
}

export async function buscarResumo(): Promise<Resumo> {
  const supabase = createAdminClient();
  const inicio = inicioDoDiaBelem();
  const contar = { count: "exact" as const, head: true };

  const [pedidosHoje, pagosHoje, aguardandoPreparo, emPreparo, avaliacoesHoje, aparelhosACaminho, aparelhosEmAnalise] =
    await Promise.all([
      supabase.from("orders").select("id", contar).gte("created_at", inicio),
      supabase.from("orders").select("total").gte("created_at", inicio).in("status", ["paid", "preparing", "shipped", "delivered"]),
      supabase.from("orders").select("id", contar).eq("status", "paid"),
      supabase.from("orders").select("id", contar).eq("status", "preparing"),
      supabase.from("trade_in_requests").select("id", contar).gte("created_at", inicio),
      supabase.from("trade_in_requests").select("id", contar).neq("status", "concluido").in("process_stage", ["awaiting_shipment", "in_transit"]),
      supabase.from("trade_in_requests").select("id", contar).neq("status", "concluido").in("process_stage", ["received", "analyzing"]),
    ]);

  const pagos = (pagosHoje.data ?? []) as { total: number }[];
  return {
    pedidosHoje: pedidosHoje.count ?? 0,
    pagosHoje: pagos.length,
    faturamentoHojeCents: Math.round(pagos.reduce((soma, p) => soma + Number(p.total ?? 0), 0) * 100),
    aguardandoPreparo: aguardandoPreparo.count ?? 0,
    emPreparo: emPreparo.count ?? 0,
    avaliacoesHoje: avaliacoesHoje.count ?? 0,
    aparelhosACaminho: aparelhosACaminho.count ?? 0,
    aparelhosEmAnalise: aparelhosEmAnalise.count ?? 0,
  };
}

export async function verificarSite(): Promise<ResultadoStatus> {
  let inicio = Date.now();
  let paginaOk = false;
  let pagina: string;
  try {
    const resposta = await fetch(process.env.NEXT_PUBLIC_SITE_URL!, { cache: "no-store", signal: AbortSignal.timeout(10000) });
    paginaOk = resposta.ok;
    pagina = `${resposta.ok ? "ok" : `erro ${resposta.status}`} · ${Date.now() - inicio} ms`;
  } catch {
    pagina = `sem resposta · ${Date.now() - inicio} ms`;
  }

  inicio = Date.now();
  const { error } = await createAdminClient().from("products").select("id", { head: true, count: "exact" }).limit(1);
  const banco = error ? `erro: ${escaparHtml(error.message)}` : `ok · ${Date.now() - inicio} ms`;

  return { paginaOk, pagina, bancoOk: !error, banco };
}

type EnderecoEntrega = {
  nome?: string;
  telefone?: string;
  city?: string;
  state?: string;
  frete_nome?: string;
  retirada_loja?: boolean;
} | null;

export function pedidoParaNotificacao(pedido: {
  id: string;
  status: string;
  total: number;
  metodo_pagamento?: string | null;
  items: unknown;
  endereco_entrega: unknown;
}): PedidoNotificacao {
  const entrega = pedido.endereco_entrega as EnderecoEntrega;
  return {
    id: pedido.id,
    status: pedido.status,
    totalCents: Math.round(Number(pedido.total) * 100),
    metodo: pedido.metodo_pagamento,
    itens: ((pedido.items ?? []) as { nome: string; quantidade: number; cor?: string | null }[]).map((i) => ({
      nome: i.nome,
      quantidade: i.quantidade,
      cor: i.cor,
    })),
    retirada: entrega?.retirada_loja === true,
    freteNome: entrega?.frete_nome,
    cidade: entrega?.city,
    uf: entrega?.state,
    clienteNome: entrega?.nome,
    clienteTelefone: entrega?.telefone,
  };
}
