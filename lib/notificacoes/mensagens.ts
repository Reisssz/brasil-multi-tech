import "server-only";
import { formatBRL } from "@/lib/pricing";
import { escaparHtml as e, type Teclado } from "./telegram";

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "https://www.brasilmultitech.com.br";
const DIVISOR = "━━━━━━━━━━━━━━━━━━";

export const ROTULO_STATUS_PEDIDO: Record<string, string> = {
  pending: "Aguardando pagamento",
  paid: "Pago",
  preparing: "Em preparação",
  shipped: "Enviado",
  delivered: "Entregue",
  cancelled: "Cancelado",
  refunded: "Reembolsado",
};

const ROTULO_PAGAMENTO: Record<string, string> = { pix: "Pix", boleto: "Boleto", cartao: "Cartão", credit_card: "Cartão" };

// Telegram não aceita cor no texto: o amarelo da marca entra pelo emoji do cabeçalho.
function cabecalho(secao: string) {
  return `🟡 <b>BRASIL MULTI TECH</b>  ·  ${secao}\n${DIVISOR}`;
}

export function horaBelem(data = new Date()) {
  return data.toLocaleString("pt-BR", { timeZone: "America/Belem", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function codigo(id: string) {
  return `#${id.slice(0, 8).toUpperCase()}`;
}

export function linkWhatsApp(telefone?: string | null, texto?: string) {
  let digitos = (telefone ?? "").replace(/\D/g, "");
  if (digitos.length === 10 || digitos.length === 11) digitos = `55${digitos}`;
  if (digitos.length < 12) return null;
  return `https://wa.me/${digitos}${texto ? `?text=${encodeURIComponent(texto)}` : ""}`;
}

export type PedidoNotificacao = {
  id: string;
  status: string;
  totalCents: number;
  metodo?: string | null;
  itens: { nome: string; quantidade: number; cor?: string | null }[];
  retirada: boolean;
  freteNome?: string | null;
  cidade?: string | null;
  uf?: string | null;
  clienteNome?: string | null;
  clienteTelefone?: string | null;
};

export function botoesPedido(p: Pick<PedidoNotificacao, "id" | "status" | "retirada" | "clienteNome" | "clienteTelefone">): Teclado {
  const painel = `${SITE_URL}/admin/pedidos/${p.id}`;
  const acoes: Teclado = [];

  if (p.status === "paid") {
    acoes.push([{ texto: "📦 Em preparação", acao: `ped:prep:${p.id}` }]);
  }
  if (["paid", "preparing"].includes(p.status)) {
    acoes.push([
      p.retirada
        ? { texto: "✅ Cliente retirou", acao: `ped:entregue:${p.id}` }
        : { texto: "🏷️ Gerar etiqueta", url: painel },
    ]);
  }
  if (p.status === "shipped") {
    acoes.push([{ texto: "✅ Marcar como entregue", acao: `ped:entregue:${p.id}` }]);
  }

  const primeiroNome = (p.clienteNome ?? "").split(" ")[0];
  const mensagemCliente =
    p.status === "pending"
      ? `Olá${primeiroNome ? `, ${primeiroNome}` : ""}! Aqui é da Brasil Multi Tech. Vimos seu pedido ${codigo(p.id)} — posso ajudar a concluir o pagamento?`
      : `Olá${primeiroNome ? `, ${primeiroNome}` : ""}! Aqui é da Brasil Multi Tech, sobre o seu pedido ${codigo(p.id)}.`;
  const whatsapp = linkWhatsApp(p.clienteTelefone, mensagemCliente);

  return [
    ...acoes,
    [{ texto: "🔗 Abrir no painel", url: painel }, ...(whatsapp ? [{ texto: "💬 WhatsApp", url: whatsapp }] : [])],
  ];
}

function corpoPedido(p: PedidoNotificacao) {
  const itens = p.itens.map((i) => `${i.quantidade}x ${e(i.nome)}${i.cor ? ` · ${e(i.cor)}` : ""}`).join("\n");
  const entrega = p.retirada
    ? "🏬 <b>Retirada na loja</b>"
    : `🚚 ${e(p.freteNome ?? "Entrega")}${p.cidade ? ` → ${e(p.cidade)}/${e(p.uf ?? "")}` : ""}`;
  return [
    `💰 <b>${formatBRL(p.totalCents)}</b>${p.metodo ? `  ·  ${e(ROTULO_PAGAMENTO[p.metodo] ?? p.metodo)}` : ""}`,
    `<blockquote>${itens}</blockquote>`,
    entrega,
    `👤 ${e(p.clienteNome ?? "Cliente")}${p.clienteTelefone ? `  ·  <code>${e(p.clienteTelefone)}</code>` : ""}`,
    `🕒 ${horaBelem()}`,
  ].join("\n");
}

export function mensagemNovoPedido(p: PedidoNotificacao) {
  return [
    cabecalho("Pedidos"),
    `🧾 <b>Novo pedido</b>  <code>${codigo(p.id)}</code>`,
    `<i>Aguardando pagamento</i>`,
    "",
    corpoPedido(p),
  ].join("\n");
}

export function mensagemPedidoPago(p: PedidoNotificacao) {
  return [
    cabecalho("Pedidos"),
    `🛒 <b>PEDIDO PAGO!</b>  <code>${codigo(p.id)}</code>`,
    `<i>${p.retirada ? "Separe o produto — o cliente vai retirar na loja." : "Separe o produto e gere a etiqueta de envio."}</i>`,
    "",
    corpoPedido(p),
  ].join("\n");
}

export function mensagemMudancaPedido(id: string, status: string, quem: string) {
  return `☑️ <code>${codigo(id)}</code> → <b>${e(ROTULO_STATUS_PEDIDO[status] ?? status)}</b>\n<i>por ${e(quem)} · ${horaBelem()}</i>`;
}

export type AvaliacaoNotificacao = {
  aparelho: string;
  valorCents: number;
  clienteNome: string;
  clienteTelefone: string;
  temNotaFiscal: boolean;
  temCaixa: boolean;
  avisos: string[];
};

export function mensagemAvaliacao(a: AvaliacaoNotificacao): { html: string; teclado: Teclado } {
  const html = [
    cabecalho("Compra de aparelhos"),
    `📱 <b>Nova avaliação recebida</b>`,
    "",
    `<b>${e(a.aparelho)}</b>`,
    `💰 Oferta: <b>${formatBRL(a.valorCents)}</b>`,
    `🧾 Nota fiscal: ${a.temNotaFiscal ? "sim" : "não"}  ·  📦 Caixa: ${a.temCaixa ? "sim" : "não"}`,
    ...(a.avisos.length > 0 ? [`<blockquote>⚠️ ${a.avisos.map(e).join("\n⚠️ ")}</blockquote>`] : []),
    `👤 ${e(a.clienteNome)}  ·  <code>${e(a.clienteTelefone)}</code>`,
    `🕒 ${horaBelem()}`,
  ].join("\n");

  const whatsapp = linkWhatsApp(
    a.clienteTelefone,
    `Olá, ${a.clienteNome.split(" ")[0]}! Aqui é da Brasil Multi Tech, sobre a avaliação do seu ${a.aparelho}.`
  );
  const teclado: Teclado = [
    [{ texto: "🔗 Ver avaliações", url: `${SITE_URL}/admin/vender` }, ...(whatsapp ? [{ texto: "💬 WhatsApp", url: whatsapp }] : [])],
  ];
  return { html, teclado };
}

export type Resumo = {
  pedidosHoje: number;
  pagosHoje: number;
  faturamentoHojeCents: number;
  aguardandoPreparo: number;
  emPreparo: number;
  avaliacoesHoje: number;
  aparelhosACaminho: number;
  aparelhosEmAnalise: number;
};

function blocoResumo(r: Resumo) {
  return [
    `📊 <b>Hoje</b>`,
    `   🧾 Pedidos: <b>${r.pedidosHoje}</b>  ·  pagos: <b>${r.pagosHoje}</b>`,
    `   💰 Faturado: <b>${formatBRL(r.faturamentoHojeCents)}</b>`,
    `   📱 Avaliações: <b>${r.avaliacoesHoje}</b>`,
    "",
    `📌 <b>Pendências</b>`,
    `   📦 Separar: <b>${r.aguardandoPreparo}</b>  ·  em preparação: <b>${r.emPreparo}</b>`,
    `   📲 Aparelhos a receber: <b>${r.aparelhosACaminho}</b>  ·  em análise: <b>${r.aparelhosEmAnalise}</b>`,
  ].join("\n");
}

export const TECLADO_PAINEL: Teclado = [
  [
    { texto: "🧾 Pedidos", url: `${SITE_URL}/admin/pedidos` },
    { texto: "📱 Avaliações", url: `${SITE_URL}/admin/vender` },
  ],
  [{ texto: "🌐 Abrir site", url: SITE_URL }],
];

export function mensagemResumo(r: Resumo) {
  return [cabecalho("Resumo"), `🕒 ${horaBelem()}`, "", blocoResumo(r)].join("\n");
}

export type ResultadoStatus = { paginaOk: boolean; pagina: string; bancoOk: boolean; banco: string };

export function mensagemStatus(s: ResultadoStatus, r: Resumo | null) {
  const ok = s.paginaOk && s.bancoOk;
  return [
    cabecalho("Monitoramento"),
    ok ? "✅ <b>Site no ar</b> — tudo funcionando" : "🚨 <b>ALERTA: problema no site</b>",
    `🕒 ${horaBelem()}`,
    "",
    `${s.paginaOk ? "🟢" : "🔴"} Página inicial: ${s.pagina}`,
    `${s.bancoOk ? "🟢" : "🔴"} Banco de dados: ${s.banco}`,
    ...(r ? ["", blocoResumo(r)] : []),
  ].join("\n");
}

export const AJUDA = [
  cabecalho("Comandos"),
  "/resumo — pedidos, faturamento e pendências de hoje",
  "/pendentes — pedidos pagos que ainda precisam sair",
  "/status — testar o site agora",
  "/ajuda — esta lista",
  "",
  "<i>Nos avisos de pedido, use os botões para mudar o status sem abrir o painel.</i>",
].join("\n");
