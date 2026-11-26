"use server";

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { revalidatePath } from "next/cache";
import { buildCatalogo, calcularOfertas, type OfferType, type RespostasEstimativa } from "@/lib/trade-in/pricing";
import { enviarEmailInstrucoesEnvio } from "@/lib/email/vender-instrucoes-envio";
import { enviarEmailContrato } from "@/lib/email/vender-contrato";
import { notificarAdmins } from "@/lib/notificacoes/telegram";
import { mensagemAvaliacao } from "@/lib/notificacoes/mensagens";

type EnviarSolicitacaoInput = RespostasEstimativa & {
  category: string;
  color?: string;
  imei: string;
  imei2: string;
  hasInvoice: boolean;
  offerType: OfferType;
  contactName: string;
  contactPhone: string;
  contactEmail: string;
};

export type MetodoEnvioTradeIn = "correios" | "loja";

const REGEX_IMEI = /^\d{15}$/;

async function buscarCatalogoPrecos() {
  const supabase = createAdminClient();
  const { data } = await supabase.from("trade_in_base_prices").select("brand, model, valor_cents");
  return buildCatalogo(data ?? []);
}

export async function enviarSolicitacao(
  input: EnviarSolicitacaoInput
): Promise<{ id: string } | { error: string }> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { error: "login_required" };
  }

  // Item 03: IMEI 1 e IMEI 2 obrigatórios, validados no servidor — nunca
  // confiamos só na checagem do formulário no navegador.
  if (!REGEX_IMEI.test(input.imei)) {
    return { error: "Informe um IMEI válido, com 15 números." };
  }
  if (!REGEX_IMEI.test(input.imei2)) {
    return { error: "Informe o IMEI 2, com 15 números." };
  }

  const catalogo = await buscarCatalogoPrecos();
  const { agoraCents, maisValorCents } = calcularOfertas(input, catalogo);
  const valorEscolhidoCents = input.offerType === "agora" ? agoraCents : maisValorCents;

  // O cliente já escolheu a modalidade e viu o valor ANTES de enviar (ele
  // seleciona o card na etapa "Oferta") — não existe contraproposta nem
  // aprovação manual de admin depois disso, então o envio já é a
  // aceitação: o registro nasce em "aceito" e segue direto pra etapa de
  // assinatura do contrato (ver effectiveStep em VenderWizard.tsx).
  const agora = new Date().toISOString();

  const { data, error } = await supabase
    .from("trade_in_requests")
    .insert({
      user_id: user.id,
      category: input.category,
      brand: input.brand,
      model: input.model,
      storage_gb: input.storageGb ?? null,
      color: input.color ?? null,
      imei: input.imei,
      imei2: input.imei2,
      turns_on: input.turnsOn,
      faz_recebe_ligacoes: input.fazRecebeLigacoes,
      wifi_bluetooth_ok: input.wifiBluetoothOk,
      marcas_de_uso: input.marcasDeUso,
      traseira_lateral_danificada: input.traseiraLateralDanificada,
      tela_danificada: input.telaDanificada,
      biometria_funciona: input.biometriaFunciona,
      camera_com_problema: input.cameraComProblema,
      saude_bateria: input.saudeBateria,
      peca_nao_genuina: input.pecaNaoGenuina,
      includes_box: input.includesBox ?? false,
      includes_charger: false,
      has_invoice: input.hasInvoice === true,
      offer_type: input.offerType,
      estimated_value_cents: valorEscolhidoCents,
      final_value_cents: valorEscolhidoCents,
      contact_name: input.contactName,
      contact_phone: input.contactPhone,
      contact_email: input.contactEmail,
      status: "aceito",
      responded_at: agora,
    })
    .select("id")
    .single();

  if (error || !data) {
    console.error("[vender/formulario] falha ao enviar solicitação:", error?.message);
    if (error?.message.includes("has_invoice")) {
      return { error: "A atualização do formulário ainda não foi aplicada no banco. Aplique a migração de nota fiscal no Supabase e tente novamente." };
    }
    if (error?.message.includes("imei")) {
      return { error: "IMEI inválido — confira se digitou os 15 números corretamente." };
    }
    return { error: "Não foi possível enviar sua solicitação. Tente novamente." };
  }

  const avaliacao = mensagemAvaliacao({
    aparelho: `${input.brand} ${input.model}${input.storageGb ? ` ${input.storageGb}GB` : ""}${input.color ? ` · ${input.color}` : ""}`,
    valorCents: valorEscolhidoCents,
    clienteNome: input.contactName,
    clienteTelefone: input.contactPhone,
    temNotaFiscal: input.hasInvoice === true,
    temCaixa: input.includesBox === true,
    avisos: [
      input.telaDanificada && "Tela danificada",
      input.traseiraLateralDanificada && "Traseira/lateral danificada",
      input.marcasDeUso === "visiveis" && "Marcas de uso visíveis",
      input.cameraComProblema && "Câmera com problema",
      !input.biometriaFunciona && "Biometria não funciona",
      input.pecaNaoGenuina && "Peça não original",
      input.saudeBateria === "inferior_80" && "Bateria abaixo de 80%",
    ].filter((aviso): aviso is string => Boolean(aviso)),
  });
  await notificarAdmins(avaliacao.html, avaliacao.teclado);

  revalidatePath("/vender/formulario");
  return { id: data.id };
}

async function buscarSolicitacaoPropria(id: string) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) return { erro: "Você precisa estar logado." as const };

  const { data: solicitacao } = await supabase
    .from("trade_in_requests")
    .select("id, user_id, status, contract_accepted_at, documento_selfie_uploaded_at, payment_method, shipping_method, process_stage, brand, model, storage_gb, color, imei, imei2, final_value_cents, estimated_value_cents, contact_name, contact_email")
    .eq("id", id)
    .single();

  if (!solicitacao || solicitacao.user_id !== user.id) {
    return { erro: "Solicitação não encontrada." as const };
  }

  return { solicitacao };
}

export async function assinarContrato(id: string, nomeCompleto: string): Promise<{ error?: string }> {
  if (nomeCompleto.trim().length < 3) {
    return { error: "Informe seu nome completo." };
  }

  const resultado = await buscarSolicitacaoPropria(id);
  if ("erro" in resultado) return { error: resultado.erro };
  if (resultado.solicitacao.status !== "aceito") {
    return { error: "Essa solicitação ainda não foi aceita." };
  }

  const assinadoEm = new Date().toISOString();
  const supabaseAdmin = createAdminClient();
  await supabaseAdmin
    .from("trade_in_requests")
    .update({
      contract_accepted_name: nomeCompleto.trim(),
      contract_accepted_at: assinadoEm,
      updated_at: assinadoEm,
    })
    .eq("id", id);

  // Item 05: cópia do contrato (já preenchido automaticamente) por e-mail.
  const s = resultado.solicitacao;
  await enviarEmailContrato({
    paraEmail: s.contact_email,
    nomeCliente: nomeCompleto.trim(),
    solicitacaoId: id,
    brand: s.brand,
    model: s.model,
    storageGb: s.storage_gb,
    color: s.color,
    imei: s.imei,
    imei2: s.imei2,
    valorCents: s.final_value_cents ?? s.estimated_value_cents ?? 0,
    assinadoEm,
  });

  revalidatePath("/vender/formulario");
  return {};
}

/**
 * Foto do cliente segurando o documento ao lado do rosto — respaldo
 * jurídico em caso de contestação. Bucket privado (`documentos-venda`),
 * upload já feito direto do navegador (mesmo padrão de
 * FormularioProduto.tsx); aqui só registramos o caminho no banco depois
 * de confirmar que o dono da solicitação é quem está enviando.
 */
export async function enviarDocumentoIdentidade(id: string, path: string): Promise<{ error?: string }> {
  const resultado = await buscarSolicitacaoPropria(id);
  if ("erro" in resultado) return { error: resultado.erro };
  if (resultado.solicitacao.status !== "aceito" || !resultado.solicitacao.contract_accepted_at) {
    return { error: "Assine o contrato antes de enviar o documento." };
  }

  const supabaseAdmin = createAdminClient();
  const { error } = await supabaseAdmin
    .from("trade_in_requests")
    .update({
      documento_selfie_path: path,
      documento_selfie_uploaded_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", id);

  if (error) {
    console.error("[vender/formulario] falha ao registrar documento:", error.message);
    return { error: "Não foi possível confirmar o envio. Tente novamente." };
  }

  revalidatePath("/vender/formulario");
  return {};
}

export async function definirRecebimento(
  id: string,
  metodo: "pix" | "transferencia",
  detalhes: string,
  metodoEnvio: MetodoEnvioTradeIn
): Promise<{ error?: string }> {
  if (detalhes.trim().length < 4) {
    return { error: metodo === "pix" ? "Informe uma chave Pix válida." : "Informe os dados bancários." };
  }
  if (metodoEnvio !== "correios" && metodoEnvio !== "loja") {
    return { error: "Escolha Correios ou entrega na loja." };
  }

  const resultado = await buscarSolicitacaoPropria(id);
  if ("erro" in resultado) return { error: resultado.erro };
  if (resultado.solicitacao.status !== "aceito" || !resultado.solicitacao.contract_accepted_at) {
    return { error: "Assine o contrato antes de escolher como receber." };
  }
  // Gate real (não só visual no wizard): sem isso dava pra chamar essa
  // action direto pulando a etapa de envio do documento.
  if (!resultado.solicitacao.documento_selfie_uploaded_at) {
    return { error: "Envie a foto do documento antes de escolher como receber." };
  }

  const supabaseAdmin = createAdminClient();
  const { error } = await supabaseAdmin
    .from("trade_in_requests")
    .update({
      payment_method: metodo,
      payment_pix_key: metodo === "pix" ? detalhes.trim() : null,
      payment_bank_details: metodo === "transferencia" ? detalhes.trim() : null,
      shipping_method: metodoEnvio,
      process_stage: "awaiting_shipment",
      updated_at: new Date().toISOString(),
    })
    .eq("id", id);

  if (error) {
    console.error("[vender/formulario] falha ao salvar envio:", error.message);
    return { error: "Não foi possível salvar a forma de envio. Atualize as migrações do Supabase e tente novamente." };
  }

  // Item 02: instruções de postagem automáticas por e-mail assim que a
  // forma de recebimento é confirmada.
  const s = resultado.solicitacao;
  await enviarEmailInstrucoesEnvio({
    paraEmail: s.contact_email,
    nomeCliente: s.contact_name,
    solicitacaoId: id,
    brand: s.brand,
    model: s.model,
    valorCents: s.final_value_cents ?? s.estimated_value_cents ?? 0,
    shippingMethod: metodoEnvio,
  });

  revalidatePath("/vender/formulario");
  return {};
}

export async function definirMetodoEnvio(id: string, metodoEnvio: MetodoEnvioTradeIn): Promise<{ error?: string }> {
  if (metodoEnvio !== "correios" && metodoEnvio !== "loja") {
    return { error: "Escolha Correios ou entrega na loja." };
  }

  const resultado = await buscarSolicitacaoPropria(id);
  if ("erro" in resultado) return { error: resultado.erro };
  const solicitacao = resultado.solicitacao;
  if (!solicitacao.payment_method || !solicitacao.documento_selfie_uploaded_at) {
    return { error: "Conclua as etapas anteriores antes de escolher o envio." };
  }

  const supabaseAdmin = createAdminClient();
  const { error } = await supabaseAdmin
    .from("trade_in_requests")
    .update({ shipping_method: metodoEnvio, process_stage: "awaiting_shipment", updated_at: new Date().toISOString() })
    .eq("id", id);

  if (error) {
    console.error("[vender/formulario] falha ao salvar método de envio:", error.message);
    return { error: "Não foi possível salvar a forma de envio. Atualize as migrações do Supabase e tente novamente." };
  }

  await enviarEmailInstrucoesEnvio({
    paraEmail: solicitacao.contact_email,
    nomeCliente: solicitacao.contact_name,
    solicitacaoId: id,
    brand: solicitacao.brand,
    model: solicitacao.model,
    valorCents: solicitacao.final_value_cents ?? solicitacao.estimated_value_cents ?? 0,
    shippingMethod: metodoEnvio,
  });

  revalidatePath("/vender/formulario");
  revalidatePath("/admin/vender");
  return {};
}

export async function registrarRastreioCorreios(id: string, codigo: string): Promise<{ error?: string }> {
  const codigoLimpo = codigo.trim().toUpperCase().replace(/\s/g, "");
  if (!/^[A-Z0-9-]{8,30}$/.test(codigoLimpo)) {
    return { error: "Informe um código de rastreio válido, com 8 a 30 letras ou números." };
  }

  const resultado = await buscarSolicitacaoPropria(id);
  if ("erro" in resultado) return { error: resultado.erro };
  if (resultado.solicitacao.shipping_method !== "correios") {
    return { error: "O código de rastreio só se aplica ao envio pelos Correios." };
  }

  const supabaseAdmin = createAdminClient();
  const { error } = await supabaseAdmin
    .from("trade_in_requests")
    .update({ shipping_tracking_code: codigoLimpo, process_stage: "in_transit", updated_at: new Date().toISOString() })
    .eq("id", id);

  if (error) {
    console.error("[vender/formulario] falha ao salvar rastreio:", error.message);
    return { error: "Não foi possível salvar o rastreio. Atualize as migrações do Supabase e tente novamente." };
  }

  revalidatePath("/vender/formulario");
  revalidatePath("/admin/vender");
  return {};
}

/**
 * Exclui a solicitação e a foto do documento a pedido do próprio cliente, pra
 * ele poder refazer a avaliação. Só antes do aparelho ser enviado/entregue —
 * depois disso o registro é necessário para análise e pagamento.
 */
export async function excluirSolicitacao(id: string): Promise<{ error?: string }> {
  const resultado = await buscarSolicitacaoPropria(id);
  if ("erro" in resultado) return { error: resultado.erro };
  const s = resultado.solicitacao;

  const podeExcluir = s.status !== "concluido" && (!s.process_stage || s.process_stage === "awaiting_shipment");
  if (!podeExcluir) {
    return { error: "Seu aparelho já está a caminho ou em análise. Fale com a loja pelo WhatsApp para cancelar." };
  }

  const supabaseAdmin = createAdminClient();
  const pasta = `${s.user_id}/${s.id}`;
  const { data: arquivos } = await supabaseAdmin.storage.from("documentos-venda").list(pasta);
  if (arquivos && arquivos.length > 0) {
    const { error: erroStorage } = await supabaseAdmin.storage
      .from("documentos-venda")
      .remove(arquivos.map((a) => `${pasta}/${a.name}`));
    if (erroStorage) {
      console.error("[vender/formulario] falha ao excluir documento:", erroStorage.message);
      return { error: "Não foi possível excluir seus dados agora. Tente novamente." };
    }
  }

  const { error } = await supabaseAdmin.from("trade_in_requests").delete().eq("id", s.id).eq("user_id", s.user_id);
  if (error) {
    console.error("[vender/formulario] falha ao excluir solicitação:", error.message);
    return { error: "Não foi possível excluir seus dados agora. Tente novamente." };
  }

  revalidatePath("/vender/formulario");
  revalidatePath("/admin/vender");
  return {};
}
