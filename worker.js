/* Fine Gestor — servidor do checkout (Cloudflare Worker)
   Pix e boleto: Asaas primeiro; se o Asaas falhar (ou não estiver configurado), Mercado Pago. Cartão: Mercado Pago (campos seguros, o número nunca passa por aqui).
   Variáveis em Settings → Variables and Secrets:
   ASAAS_API_KEY (secret, começa com $aact_prod_) · ASAAS_WEBHOOK_TOKEN (secret, senha de 32+ caracteres, a mesma digitada no webhook do Asaas). O Asaas só liga com as duas.
   ASAAS_AMBIENTE=teste só num servidor separado de testes: sem isso, uma chave de testes ($aact_hmlg_) é ignorada.
   MP_ACCESS_TOKEN (secret) · PRICE (ex.: 59.90) · ALLOWED_ORIGIN (endereços do programa, separados por vírgula, ex.: https://seuusuario.github.io, https://fine.seudominio.com.br) · TG_TOKEN (secret) e TG_CHAT (alerta pelo Telegram)
   Grupo com tópicos: TG_CHAT = ID do grupo (-100…) · TG_TOPIC = ID do tópico Pagamentos (número) · TG_TOPIC_SUPORTE = tópico 🔵 Suporte (chamados abertos no programa) · TG_TOPIC_AVISOS = tópico 🔔 Avisos clientes (acompanhamento dos alertas, sem dados pessoais)
   Alertas dos clientes: TG_BOT_TOKEN (secret, bot dos clientes) · TG_BOT_SECRET (secret, senha do webhook do bot) · cron a cada 15 min
   Chave automática: SUPABASE_URL · SUPABASE_SERVICE_KEY (secret) · APP_URL (endereço do programa)
   Central PJM (administrador principal): não precisa de variável nova; crie as tabelas com o arquivo central.sql
   Respostas do suporte pelo painel: rode o arquivo suporte.sql no Supabase (também usa TG_BOT_TOKEN e APP_URL)
   Opcional: um KV chamado SEEN, para não repetir o aviso da mesma venda.
   No painel do Asaas: Integrações → Webhooks → URL = https://SEU-WORKER/webhook/asaas, com o token acima, envio sequencial, eventos de cobranças.
   No painel do Mercado Pago: Webhooks → Configurar notificações → URL = https://SEU-WORKER/webhook, evento "Order (Mercado Pago)". */
const ORDER = /^ORD[0-9A-Za-z]+$/;
const mapStatus = (s) => (s === 'processed' ? 'approved' : ['failed', 'canceled', 'expired'].includes(s) ? 'rejected' : 'pending');

/* o programa pode abrir em mais de um endereço: devolve o de quem chamou, se estiver na lista; senão, o primeiro */
function origemLiberada(req, env) {
  const lista = String(env.ALLOWED_ORIGIN || '*').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
  const origem = req.headers.get('Origin') || '';
  return lista.includes(origem) ? origem : lista[0] || '*';
}

export default {
  async scheduled(event, env, ctx) { const now = new Date((event && event.scheduledTime) || Date.now()); ctx.waitUntil(runAlerts(env, now)); if (Math.floor(now.getUTCMinutes() / 15) === 2) ctx.waitUntil(conciliar(env, now)); },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = {
      'Access-Control-Allow-Origin': origemLiberada(req, env),
      'Vary': 'Origin',
      'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };
    const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    try {
      /* 1) cria a cobrança — o valor vem SEMPRE do servidor, nunca da página */
      if (url.pathname === '/pay' && req.method === 'POST') return await handlePay(await req.json(), env, json);
      /* 2) a página pergunta se já foi pago (devolve só o status) */
      if (url.pathname === '/status') {
        const id = url.searchParams.get('id') || '';
        if (ASAAS_ID.test(id)) return json({ status: statusAsaas(await asaas(env, '/payments/' + id)) });
        if (!ORDER.test(id)) return json({ error: 'id inválido' }, 400);
        const d = await (await mpFetch(env, '/v1/orders/' + id)).json();
        return json({ status: mapStatus(d.status) });
      }
      /* Central PJM: só responde a pedido assinado ou a um código válido */
      if (url.pathname === '/api/central') {
        try { return await conexaoCentral(env).atender(req); }
        catch (e) { if (e instanceof CentralErro) return json({ ok: false, erro: e.message }, e.status); throw e; }
      }
      if (url.pathname === '/admin/central') return await handleAdminCentral(req, env, json, url.origin);
      /* chamados de suporte abertos dentro do programa */
      if (url.pathname === '/suporte' && req.method === 'POST') return handleSuporte(req, env, json);
      /* respostas do suporte, escritas no painel do administrador */
      if (url.pathname === '/admin/suporte') return await handleAdminSuporte(req, env, json);
      /* bot dos clientes: o Telegram avisa aqui quando alguém fala com o bot */
      if (url.pathname === '/tg' && req.method === 'POST') return handleTg(req, env, json);
      /* 3) o Asaas avisa aqui (com a senha do webhook); conferimos na API antes de liberar */
      if (url.pathname === '/webhook/asaas' && req.method === 'POST') return handleAsaasWebhook(req, env, ctx, json);
      /* 4) o Mercado Pago avisa aqui; conferimos na API e alertamos você */
      if (url.pathname === '/webhook') {
        let id = url.searchParams.get('data.id');
        if (!id) { try { id = ((await req.json()).data || {}).id; } catch (e) {} }
        if (id && ORDER.test(String(id))) ctx.waitUntil(notify(String(id), env));
        return json({ ok: true });
      }
    } catch (e) { console.log('ERRO em', url.pathname, msgErro(e)); return json({ error: 'Erro interno.' }, 500); }
    return json({ error: 'não encontrado' }, 404);
  },
};


/* ---------- pagamentos ---------- */
const ASAAS_ID = /^pay_[0-9A-Za-z]+$/;
const REF = 'FG:';                          /* marca as cobranças do Fine Gestor na conta do Asaas; as outras são ignoradas */
const PAGO_ASAAS = ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'];
const msgErro = (e) => (e && e.message ? e.message : String(e));
const soNum = (v) => String(v || '').replace(/\D/g, '');
const clean = (v, n) => String(v || '').replace(/[<>|]/g, '').trim().slice(0, n);

function docOk(d) {
  if (!/^(\d{11}|\d{14})$/.test(d) || /^(\d)\1+$/.test(d)) return false;
  const dv = (base, pesos) => { const r = pesos.reduce((s, p, i) => s + p * Number(base[i]), 0) % 11; return r < 2 ? 0 : 11 - r; };
  const p1 = d.length === 11 ? [10, 9, 8, 7, 6, 5, 4, 3, 2] : [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  const p2 = d.length === 11 ? [11, ...p1] : [6, ...p1];
  return dv(d, p1) === Number(d[p1.length]) && dv(d, p2) === Number(d[p2.length]);
}

/* aceita o formato da página atual e o da página anterior (formData), para quem estiver com ela aberta */
function lerPedido(b) {
  const f = b.formData, fp = (f && f.payer) || {};
  const orderId = /^[0-9A-Za-z-]{16,64}$/.test(String(b.orderId || '')) ? String(b.orderId) : crypto.randomUUID();
  const p = { orderId, nome: clean(b.nome, 80), whatsapp: soNum(b.whatsapp).slice(0, 13) };
  if (f) {
    const pm = String(f.payment_method_id || '');
    return { ...p, antigo: true, email: clean(fp.email, 120), doc: soNum((fp.identification || {}).number).slice(0, 14), metodo: pm === 'pix' ? 'pix' : f.token ? 'cartao' : 'boleto', token: f.token, bandeira: pm, debito: /debit/i.test(String(b.paymentTypeId || b.selected || '')), endereco: fp.address };
  }
  const e = b.endereco || {};
  const endereco = { zip_code: soNum(e.cep).slice(0, 8), street_name: clean(e.rua, 100), street_number: clean(e.numero, 12), neighborhood: clean(e.bairro, 60), city: clean(e.cidade, 60), state: clean(e.uf, 2).toUpperCase() };
  return { ...p, email: clean(b.email, 120), doc: soNum(b.doc).slice(0, 14), metodo: String(b.metodo || ''), token: b.token, bandeira: clean(b.bandeira, 30), debito: b.debito === true, endereco: endereco.zip_code.length === 8 && endereco.street_name && endereco.street_number && endereco.neighborhood && endereco.city && endereco.state.length === 2 ? endereco : null };
}

async function handlePay(b, env, json) {
  const p = lerPedido(b);
  if (!['pix', 'boleto', 'cartao'].includes(p.metodo) || (p.metodo === 'cartao' && !p.token)) return json({ error: 'Escolha a forma de pagamento.' }, 400);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email)) return json({ error: 'Confira o e-mail.' }, 400);
  if (!p.antigo && (p.nome.length < 3 || p.whatsapp.length < 10)) return json({ error: 'Confira o nome e o WhatsApp.' }, 400);
  if (!p.antigo && !docOk(p.doc)) return json({ error: 'Confira o CPF ou CNPJ.' }, 400);
  p.valor = Number(env.PRICE);
  if (!(p.valor > 0)) throw new Error('PRICE inválido');

  let d = null, reserva = '';
  if (p.metodo !== 'cartao' && asaasLigado(env) && docOk(p.doc)) {
    try { d = await criarAsaas(env, p); }
    catch (e) { reserva = msgErro(e); console.log('Asaas falhou, usando o Mercado Pago:', reserva); }
  }
  if (!d) {
    if (p.metodo === 'boleto' && !p.endereco) return json({ precisa: 'endereco' });   /* só o boleto do Mercado Pago exige endereço */
    d = await criarMp(env, p);
    if (d.error) return json({ error: d.error }, 400);
  }
  const sb = sbClient(env);
  if (sb) {
    const status = d.status === 'rejected' ? 'cancelado' : 'aguardando';
    try {
      await gravarPedido(sb, { id: d.id, nome: p.nome, email: p.email, whatsapp: p.whatsapp, valor: p.valor, forma: p.metodo === 'cartao' ? p.bandeira : p.metodo, status, documento: p.doc }, 'ignore-duplicates');
      if (!d.reaproveitada) await logEvent(sb, d.id, 'pedido_criado', status + ' · ' + d.gateway);
      if (reserva) await logEvent(sb, d.id, 'gateway_reserva', reserva);
    } catch (e) { console.log('ERRO ao gravar o pedido:', msgErro(e)); }   /* o aviso de pagamento grava de novo */
  }
  return json({ ...d, metodo: p.metodo, valor: p.valor });
}

async function gravarPedido(sb, o, modo) {
  const { documento, ...base } = o, prefer = 'resolution=' + modo + ',return=minimal';
  let r = await sb('/orders', 'POST', documento ? o : base, prefer);
  if (!r.ok && documento) r = await sb('/orders', 'POST', base, prefer);   /* coluna das notas ainda não criada: grava sem o documento */
  if (!r.ok) throw new Error('gravar pedido HTTP ' + r.status);
}

/* --- Asaas --- */
const chaveAsaas = (env) => String(env.ASAAS_API_KEY || '').trim();
function asaasLigado(env) {
  const k = chaveAsaas(env);
  if (!k || String(env.ASAAS_WEBHOOK_TOKEN || '').trim().length < 32) return false;   /* sem o webhook ninguém seria avisado do pagamento */
  if (k.startsWith('$aact_hmlg_') && env.ASAAS_AMBIENTE !== 'teste') { console.log('AVISO: ASAAS_API_KEY é de testes; Asaas desligado'); return false; }
  return true;
}
async function asaas(env, path, method, body) {
  const k = chaveAsaas(env), host = k.startsWith('$aact_hmlg_') ? 'api-sandbox' : 'api';
  const r = await fetch('https://' + host + '.asaas.com/v3' + path, {
    method: method || 'GET', signal: AbortSignal.timeout(8000),
    headers: { access_token: k, 'User-Agent': 'FineGestor', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error('Asaas ' + (method || 'GET') + ' ' + path.split(/[/?]/)[1] + ' HTTP ' + r.status + ' ' + (d.errors || []).map((x) => x.code).join(',')); e.http = r.status; throw e; }
  return d;
}
/* o boleto pago no vencimento só compensa dias depois: até lá, "vencido" ainda é pendente */
function statusAsaas(d) {
  if (d.deleted) return 'rejected';
  if (PAGO_ASAAS.includes(d.status)) return 'approved';
  if (d.status === 'OVERDUE') return d.billingType === 'BOLETO' && brtNow(new Date()).today <= addD(d.dueDate, 5) ? 'pending' : 'rejected';
  return /REFUND|CHARGEBACK/.test(d.status) ? 'rejected' : 'pending';
}
async function detalhesAsaas(env, d, tipo) {
  const base = { id: d.id, status: 'pending', gateway: 'asaas', vence: d.dueDate };
  if (tipo === 'PIX') {
    const q = await asaas(env, '/payments/' + d.id + '/pixQrCode');
    if (!q.payload) throw new Error('Asaas não devolveu o código Pix');
    const exp = String(q.expirationDate || '').slice(0, 10);
    return { ...base, qr_code: q.payload, qr_code_base64: q.encodedImage, vence: exp && exp < d.dueDate ? exp : d.dueDate };
  }
  const l = await asaas(env, '/payments/' + d.id + '/identificationField');
  if (!l.identificationField) throw new Error('Asaas não devolveu a linha digitável');
  return { ...base, linha: l.identificationField, barra: l.barCode, ticket_url: d.bankSlipUrl };
}
async function criarAsaas(env, p) {
  const tipo = p.metodo === 'pix' ? 'PIX' : 'BOLETO', ref = REF + p.orderId, { today } = brtNow(new Date());
  /* clique duplo, página recarregada ou troca de Pix para boleto: nunca deixar duas cobranças abertas para a mesma compra */
  const antes = ((await asaas(env, '/payments?limit=20&externalReference=' + encodeURIComponent(ref))).data || []).filter((x) => !x.deleted);
  const paga = antes.find((x) => PAGO_ASAAS.includes(x.status));
  if (paga) return { id: paga.id, status: 'approved', gateway: 'asaas', reaproveitada: true };
  const igual = antes.find((x) => x.status === 'PENDING' && x.billingType === tipo && Number(x.value) === p.valor && x.dueDate >= today);
  for (const x of antes) if (x !== igual && x.status === 'PENDING') await asaas(env, '/payments/' + x.id, 'DELETE').catch((e) => console.log('não apagou cobrança antiga:', msgErro(e)));
  if (igual) return { ...await detalhesAsaas(env, igual, tipo), reaproveitada: true };

  let cli = ((await asaas(env, '/customers?limit=10&cpfCnpj=' + p.doc)).data || []).find((x) => !x.deleted);
  if (!cli) {
    const fone = p.whatsapp.replace(/^55(?=\d{10,11}$)/, '');
    cli = await asaas(env, '/customers', 'POST', { name: p.nome, email: p.email, cpfCnpj: p.doc, notificationDisabled: true, ...(/^\d{2}9\d{8}$/.test(fone) ? { mobilePhone: fone } : {}) });
  }
  const d = await asaas(env, '/payments', 'POST', { customer: cli.id, billingType: tipo, value: p.valor, dueDate: addD(today, tipo === 'PIX' ? 1 : 3), description: 'Fine Gestor - licença de uso, pagamento único', externalReference: ref });
  try { return await detalhesAsaas(env, d, tipo); }
  catch (e) { await asaas(env, '/payments/' + d.id, 'DELETE').catch(() => {}); throw e; }   /* não deixa cobrança órfã antes de ir para a reserva */
}

async function igualSeguro(a, b) {
  const h = async (t) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
  const [x, y] = [await h(a), await h(b)];
  let dif = 0; for (let i = 0; i < x.length; i++) dif |= x[i] ^ y[i];
  return dif === 0;
}
const EVENTOS_ASAAS = /^PAYMENT_(CONFIRMED|RECEIVED|OVERDUE|DELETED|REFUNDED|PARTIALLY_REFUNDED|CHARGEBACK_REQUESTED)$/;
async function handleAsaasWebhook(req, env, ctx, json) {
  const senha = String(env.ASAAS_WEBHOOK_TOKEN || '').trim();
  if (senha.length < 32 || !(await igualSeguro(req.headers.get('asaas-access-token') || '', senha))) return json({ error: 'não autorizado' }, 401);
  let b; try { b = await req.json(); } catch (e) { return json({ error: 'dados' }, 400); }
  const pay = b.payment || {}, id = String(pay.id || '');
  if (!EVENTOS_ASAAS.test(String(b.event)) || !ASAAS_ID.test(id) || !String(pay.externalReference || '').startsWith(REF)) return json({ ok: true });
  /* se algo falhar aqui, a resposta é erro e o Asaas envia de novo */
  try { await tratarAsaas(env, ctx, id); } catch (e) { console.log('ERRO webhook asaas:', id, msgErro(e)); return json({ error: 'tente de novo' }, 500); }
  if (/REFUNDED|CHARGEBACK/.test(b.event)) ctx.waitUntil(avisoPagamentos(env, (/CHARGEBACK/.test(b.event) ? '⚠️ <b>Pagamento contestado no Asaas</b>' : /PARTIALLY/.test(b.event) ? '↩️ <b>Reembolso parcial no Asaas</b>' : '↩️ <b>Reembolso feito no Asaas</b>') + '\nPedido: ' + esc(id) + '\nA licença continua ativa. Para desativar, abra o painel e use Reembolso.'));
  return json({ ok: true });
}
/* confere a cobrança na API do Asaas e atualiza o pedido; pode rodar várias vezes sem duplicar */
async function tratarAsaas(env, ctx, id) {
  let d;
  try { d = await asaas(env, '/payments/' + id); } catch (e) { if (e.http === 404) return; throw e; }
  if (!String(d.externalReference || '').startsWith(REF)) return;
  const sb = sbClient(env); if (!sb) throw new Error('Supabase não configurado');
  const r = await sb('/orders?select=nome,email,whatsapp,valor,forma,status,documento&id=eq.' + id + '&limit=1');
  if (!r.ok) throw new Error('consulta de pedido HTTP ' + r.status);
  let o = ((await r.json()) || [])[0];
  const st = statusAsaas(d);
  if (st === 'rejected' && (d.deleted || d.status === 'OVERDUE')) {
    if (o && o.status === 'aguardando') { await sb('/orders?id=eq.' + id + '&status=eq.aguardando', 'PATCH', { status: 'cancelado' }, 'return=minimal'); await logEvent(sb, id, 'cancelado', d.deleted ? 'cobrança apagada' : 'vencida sem pagamento'); }
    return;
  }
  if (st !== 'approved' || (o && o.status === 'reembolsado')) return;
  if (Number(d.value) + 0.005 < Number((o && o.valor) || env.PRICE)) { await logEvent(sb, id, 'valor_divergente', 'R$ ' + d.value); console.log('ERRO: valor pago menor que o do pedido', id); return; }
  if (!o) { const c = await asaas(env, '/customers/' + d.customer); o = { nome: c.name, email: c.email, whatsapp: c.mobilePhone ? '55' + soNum(c.mobilePhone) : '', documento: soNum(c.cpfCnpj) }; }
  const venda = { id, nome: o.nome || '', email: o.email || '', whatsapp: soNum(o.whatsapp), valor: Number(d.value), forma: d.billingType === 'PIX' ? 'pix' : 'boleto', documento: soNum(o.documento), gateway: 'Asaas' };
  const lic = await ensureLicense(env, venda);
  if (lic.nova) ctx.waitUntil(alertarVenda(env, venda, lic).catch((e) => console.log('ERRO no aviso:', msgErro(e))));
}
/* de hora em hora: confere os pedidos em aberto, para o caso de algum aviso de pagamento ter se perdido */
async function conciliar(env, now) {
  const sb = sbClient(env); if (!sb) return;
  const r = await sb('/orders?select=id&status=eq.aguardando&created_at=gt.' + encodeURIComponent(new Date(now.getTime() - 10 * 86400000).toISOString()) + '&order=created_at.desc&limit=8');
  if (!r.ok) { console.log('conciliação: consulta HTTP', r.status); return; }
  for (const { id } of (await r.json()) || []) {
    if (ORDER.test(id)) await notify(id, env);
    else if (ASAAS_ID.test(id) && chaveAsaas(env)) { const espera = []; await tratarAsaas(env, { waitUntil: (x) => espera.push(x) }, id).catch((e) => console.log('conciliação:', id, msgErro(e))); await Promise.all(espera); }
  }
}

/* --- Mercado Pago --- */
const mpFetch = (env, path, opt = {}) => fetch('https://api.mercadopago.com' + path, {
  ...opt, signal: AbortSignal.timeout(20000), headers: { Authorization: 'Bearer ' + env.MP_ACCESS_TOKEN, 'Content-Type': 'application/json', ...(opt.headers || {}) },
});
const RECUSA = {
  insufficient_amount: 'O cartão está sem limite ou saldo para esta compra.', bad_filled_card_data: 'Confira os dados do cartão.', bad_filled_security_code: 'Confira o código de segurança do cartão.', bad_filled_date: 'Confira a validade do cartão.', bad_filled_card_number: 'Confira o número do cartão.',
  required_call_for_authorize: 'O banco pediu a sua autorização. Ligue para o banco ou autorize no aplicativo e tente de novo.', card_disabled: 'O cartão está desativado. Fale com o banco ou use outro cartão.', max_attempts_exceeded: 'Muitas tentativas com este cartão. Use outro cartão ou pague com Pix.', cc_rejected_duplicated_payment: 'Já existe um pagamento igual com este cartão. Aguarde alguns minutos antes de tentar de novo.',
};
async function criarMp(env, p) {
  const amount = p.valor.toFixed(2), partes = p.nome.split(/\s+/).filter(Boolean);
  const payer = { email: p.email };
  if (p.doc) payer.identification = { type: p.doc.length > 11 ? 'CNPJ' : 'CPF', number: p.doc };
  let tries;
  if (p.metodo === 'pix') tries = [{ payment_method: { id: 'pix', type: 'bank_transfer' }, expiration_time: 'P1D' }];
  else if (p.metodo === 'cartao') tries = [{ payment_method: { id: p.bandeira, type: p.debito ? 'debit_card' : 'credit_card', token: String(p.token), installments: 1 } }];
  else {
    payer.first_name = partes[0] || ''; payer.last_name = partes.slice(1).join(' ') || partes[0] || ''; payer.address = p.endereco;
    tries = ['boleto', 'bolbradesco'].map((id) => ({ payment_method: { id, type: 'ticket' }, expiration_time: 'P3D' }));
  }
  const description = ['Fine Gestor', p.nome, p.email, p.whatsapp].join(' | ');
  let d = {}, ok = false;
  for (let i = 0; i < tries.length && !ok; i++) {
    const body = JSON.stringify({ type: 'online', processing_mode: 'automatic', total_amount: amount, external_reference: p.orderId, description, payer, transactions: { payments: [{ amount, ...tries[i] }] } });
    /* mesma tentativa = mesma chave (não cobra duas vezes); dados corrigidos ou outro cartão = chave nova */
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
    const chave = p.orderId + '-' + Array.from(h.slice(0, 8), (x) => x.toString(16).padStart(2, '0')).join('');
    const r = await mpFetch(env, '/v1/orders', { method: 'POST', headers: { 'X-Idempotency-Key': chave }, body });
    d = await r.json().catch(() => ({})); ok = r.ok;
    if (!ok) console.log('Mercado Pago HTTP', r.status, (d.errors || []).map((e) => e.code).join(','));
  }
  const ordem = d.id ? d : d.data || {}, pay = ((ordem.transactions || {}).payments || [])[0] || {};
  if (!ok || mapStatus(ordem.status) === 'rejected') {
    const texto = JSON.stringify([pay.status_detail, d.errors]);
    const motivo = Object.keys(RECUSA).find((k) => texto.includes(k));
    if (p.metodo === 'cartao') return { error: motivo ? RECUSA[motivo] : 'O pagamento não foi aprovado. Tente outro cartão ou pague com Pix.' };
    return { error: 'Não foi possível gerar a cobrança agora. Tente de novo em instantes ou escolha outra forma de pagamento.' };
  }
  const pm = pay.payment_method || {}, { today } = brtNow(new Date());
  return { id: ordem.id, status: mapStatus(ordem.status), gateway: 'mercadopago', qr_code: pm.qr_code, qr_code_base64: pm.qr_code_base64, linha: pm.digitable_line, barra: pm.barcode_content, ticket_url: pm.ticket_url, vence: p.metodo === 'cartao' ? undefined : addD(today, p.metodo === 'pix' ? 1 : 3) };
}


/* ---------- alertas de vencimento por Telegram (clientes) ---------- */
const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dm = (d) => d.slice(8, 10) + '/' + d.slice(5, 7);
function brtNow(now) { const b = new Date(now.getTime() - 3 * 3600 * 1000); return { hour: b.getUTCHours(), today: b.toISOString().slice(0, 10) }; }
function addD(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

function buildDigest(agenda, agendaAt, dias, today, now) {
  const items = (agenda && agenda.items) || [];
  const lim = addD(today, Math.max(0, Number(dias) || 0));
  const late = items.filter((i) => i.d < today), hoje = items.filter((i) => i.d === today), prox = items.filter((i) => i.d > today && i.d <= lim);
  if (!late.length && !hoje.length && !prox.length) return '';
  const row = (i, wd) => '• ' + (wd ? dm(i.d) + ' · ' : '') + esc(i.n) + ' — ' + (i.k === 'in' ? '+' : '') + brl(i.v);
  const blk = (t, a, wd) => (a.length ? '\n' + t + '\n' + a.slice(0, 8).map((i) => row(i, wd)).join('\n') + (a.length > 8 ? '\n… e mais ' + (a.length - 8) : '') + '\n' : '');
  let h = '🔔 <b>Fine Gestor — seu resumo</b>\n' + blk('⚠️ <b>Atrasadas</b>', late, true) + blk('📅 <b>Hoje</b>', hoje, false) + blk('🗓 <b>Próximos ' + (Number(dias) || 0) + ' dias</b>', prox, true);
  h += '\nAbra o Fine Gestor para marcar como pago ou recebido.';
  const age = agendaAt ? Math.floor((now.getTime() - new Date(agendaAt).getTime()) / 86400000) : null;
  if (age !== null && age >= 7) h += '\n⚠️ Seus dados não sincronizam há ' + age + ' dias. Abra o programa para atualizar este resumo.';
  return h;
}

async function tgSend(token, chat, html) {
  const r = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text: html, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  return r.status;
}


/* acompanhamento dos alertas no grupo do dono (tópico Avisos clientes). Só números, nunca dados de cliente. */
const avisoOn = (env) => !!(String(env.TG_TOKEN || '').trim() && String(env.TG_CHAT || '').trim() && Number(String(env.TG_TOPIC_AVISOS || '').trim()));
async function avisoAdmin(env, html) {
  const tk = String(env.TG_TOKEN || '').trim(), chat = String(env.TG_CHAT || '').trim(), topic = Number(String(env.TG_TOPIC_AVISOS || '').trim()) || 0;
  if (!tk || !chat || !topic) return;
  try {
    const r = await fetch('https://api.telegram.org/bot' + tk + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, message_thread_id: topic, text: html, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    if (!r.ok) console.log('aviso admin: Telegram HTTP', r.status);
  } catch (e) { console.log('aviso admin: erro', e && e.message ? e.message : String(e)); }
}
async function contar(sb, query) {
  const r = await sb('/alert_prefs?select=user_id&' + query + '&limit=1000');
  return r.ok ? ((await r.json()) || []).length : 0;
}
const CONECTADOS = 'enabled=eq.true&chat_id=not.is.null';

async function runAlerts(env, now) {
  const sb = sbClient(env), token = String(env.TG_BOT_TOKEN || '').trim();
  if (!sb || !token) return;
  const { hour, today } = brtNow(now);
  if (hour === 23 && now.getUTCMinutes() < 15 && avisoOn(env)) {            /* relatório diário para o dono, uma vez por dia */
    const conectados = await contar(sb, CONECTADOS), enviados = await contar(sb, 'last_sent=eq.' + today);
    await avisoAdmin(env, '📊 <b>Resumo do dia — alertas de clientes</b>\nClientes conectados: ' + conectados + '\nReceberam o resumo hoje: ' + enviados);
  }
  const r = await sb('/alert_prefs?select=user_id,chat_id,dias,agenda,agenda_at,last_sent&enabled=eq.true&chat_id=not.is.null&hora=eq.' + hour + '&limit=100');
  if (!r.ok) { console.log('alertas: consulta HTTP', r.status); return; }
  const todo = ((await r.json()) || []).filter((p) => p.last_sent !== today).slice(0, 20);   /* limite de chamadas por execução */
  if (!todo.length) return;
  const ids = todo.map((p) => p.user_id).join(',');
  const fm = await sb('/family_members?select=member_id,owner_id&member_id=in.(' + ids + ')');   /* convidado usa a licença do dono */
  const donoDe = new Map((fm.ok ? await fm.json() : []).map((x) => [x.member_id, x.owner_id]));
  const todos = Array.from(new Set([...todo.map((p) => p.user_id), ...donoDe.values()])).join(',');
  const lr = await sb('/licenses?select=user_id&status=eq.ativa&user_id=in.(' + todos + ')');
  const ok = new Set((lr.ok ? await lr.json() : []).map((l) => l.user_id));
  for (const p of todo) {
    if (!ok.has(donoDe.get(p.user_id) || p.user_id)) continue;
    const text = buildDigest(p.agenda, p.agenda_at, p.dias, today, now);
    let st = 200;
    if (text) st = await tgSend(token, p.chat_id, text);
    if (st === 403 || st === 400) { await sb('/alert_prefs?user_id=eq.' + p.user_id, 'PATCH', { enabled: false, chat_id: null }, 'return=minimal'); console.log('alertas: bot bloqueado, desligado', p.user_id); if (avisoOn(env)) await avisoAdmin(env, '⚠️ Um cliente bloqueou o bot; os alertas dele foram desligados.\nConectados agora: ' + await contar(sb, CONECTADOS)); continue; }
    if (st === 200) await sb('/alert_prefs?user_id=eq.' + p.user_id, 'PATCH', { last_sent: today }, 'return=minimal');
    console.log('alertas: enviado', p.user_id, text ? 'resumo' : 'nada a avisar', st);
  }
}

async function handleTg(req, env, json) {
  if (!env.TG_BOT_SECRET || req.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TG_BOT_SECRET) return json({ error: 'não autorizado' }, 401);
  let u; try { u = await req.json(); } catch (e) { return json({ ok: true }); }
  const m = u && u.message; if (!m || !m.chat || m.chat.type !== 'private') return json({ ok: true });
  const sb = sbClient(env), token = String(env.TG_BOT_TOKEN || '').trim(), text = String(m.text || '').trim(), chat = m.chat.id;
  const say = (t) => tgSend(token, chat, t).catch(() => {});
  if (!sb || !token) return json({ ok: true });
  if (/^\/start/.test(text)) {
    const code = (text.split(/\s+/)[1] || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!code) { await say('Olá! Para receber os alertas do Fine Gestor aqui, abra o programa em ⚙️ → Conta e nuvem → Alertas por Telegram e toque em <b>Conectar Telegram</b>.'); return json({ ok: true }); }
    const lr = await sb('/telegram_links?select=user_id&code=eq.' + code + '&expires_at=gt.' + encodeURIComponent(new Date().toISOString()));
    const row = lr.ok ? ((await lr.json()) || [])[0] : null;
    if (!row) { await say('Este código expirou ou não é válido. Volte ao programa e toque em <b>Conectar Telegram</b> de novo.'); return json({ ok: true }); }
    const up = await sb('/alert_prefs', 'POST', { user_id: row.user_id, chat_id: chat, enabled: true }, 'resolution=merge-duplicates,return=minimal');
    await sb('/telegram_links?code=eq.' + code, 'DELETE', null, 'return=minimal');
    if (up.ok && avisoOn(env)) await avisoAdmin(env, '🔔 <b>Novo cliente conectou o Telegram</b>\nConectados agora: ' + await contar(sb, CONECTADOS));
    await say(up.ok ? '✅ <b>Conectado!</b> Você vai receber aqui o resumo dos vencimentos. Ajuste o horário e a antecedência no programa. Para parar a qualquer momento, envie /parar.' : 'Não foi possível conectar agora. Tente de novo em instantes.');
    return json({ ok: true });
  }
  if (/^\/parar/.test(text)) {
    const pr = await sb('/alert_prefs?chat_id=eq.' + chat, 'PATCH', { enabled: false }, 'return=representation');
    const afetados = pr.ok ? ((await pr.json()) || []) : [];
    if (afetados.length && avisoOn(env)) await avisoAdmin(env, 'ℹ️ Um cliente desligou os alertas (/parar).\nConectados agora: ' + await contar(sb, CONECTADOS));
    await say('Alertas desligados. Para voltar a receber, ative em ⚙️ → Alertas por Telegram, no programa.');
    return json({ ok: true });
  }
  await say('Eu envio o resumo dos seus vencimentos do Fine Gestor. Para configurar, use ⚙️ → Alertas por Telegram no programa. Envie /parar para desligar.');
  return json({ ok: true });
}


/* ---------- suporte: chamados do programa vão para o tópico Suporte do grupo ---------- */
async function handleSuporte(req, env, json) {
  const sb = sbClient(env);
  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!sb || !jwt) return json({ error: 'login' }, 401);
  const ur = await fetch(String(env.SUPABASE_URL).trim().replace(/\/+$/, '') + '/auth/v1/user', { headers: { apikey: String(env.SUPABASE_SERVICE_KEY).trim(), Authorization: 'Bearer ' + jwt } });
  const user = ur.ok ? await ur.json() : null;                    /* quem manda é confirmado pelo Supabase, nunca pelo que a página diz */
  if (!user || !user.id) return json({ error: 'login' }, 401);
  let b; try { b = await req.json(); } catch (e) { return json({ error: 'dados' }, 400); }
  const assunto = String(b.assunto || '').trim(), mensagem = String(b.mensagem || '').trim();
  if (!assunto || !mensagem || assunto.length > 120 || mensagem.length > 2000) return json({ error: 'dados' }, 400);
  const fr = await sb('/family_members?select=owner_id&member_id=eq.' + user.id + '&limit=1');   /* convidado: vale a licença do dono */
  const dono = fr.ok ? (((await fr.json()) || [])[0] || {}).owner_id : '';
  const lr = await sb('/licenses?select=chave,order_id,nome&user_id=eq.' + (dono || user.id) + '&status=eq.ativa&limit=1');
  const lic = lr.ok ? ((await lr.json()) || [])[0] : null;
  if (!lic) return json({ error: 'licenca' }, 403);
  const cr = await sb('/support_tickets?select=id&user_id=eq.' + user.id + '&created_at=gt.' + encodeURIComponent(new Date(Date.now() - 3600 * 1000).toISOString()) + '&limit=10');
  if (cr.ok && ((await cr.json()) || []).length >= 5) return json({ error: 'limite' }, 429);   /* no máximo 5 chamados por hora */
  let nome = lic.nome || '', zap = '';
  if (lic.order_id) {
    const or = await sb('/orders?select=nome,whatsapp&id=eq.' + encodeURIComponent(lic.order_id) + '&limit=1');
    const o = or.ok ? ((await or.json()) || [])[0] : null;
    if (o) { nome = o.nome || nome; zap = String(o.whatsapp || '').replace(/\D/g, ''); }
  }
  const ref = Array.from(crypto.getRandomValues(new Uint8Array(3)), (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  const tk = String(env.TG_TOKEN || '').trim(), chat = String(env.TG_CHAT || '').trim(), topic = Number(String(env.TG_TOPIC_SUPORTE || '').trim()) || 0;
  if (!tk || !chat) return json({ error: 'indisponivel' }, 503);
  const wa = zap ? 'https://wa.me/' + (zap.length === 10 || zap.length === 11 ? '55' : '') + zap + '?text=' + enc('Olá' + (nome ? ', ' + nome.split(' ')[0] : '') + '! Sobre o seu chamado #' + ref + ' (' + assunto + '):') : '';
  const app = String(env.APP_URL || '').trim(), painel = /^https:\/\//.test(app) ? app.replace(/\/*$/, '/') + 'admin.html#suporte' : '';
  const msgEsc = esc(mensagem).slice(0, 2500).replace(/&[a-z]*$/, '') + (esc(mensagem).length > 2500 ? '…' : '');
  const html = '🔵 <b>Novo chamado #' + ref + '</b>\n\n<b>Assunto:</b> ' + esc(assunto) + '\n<b>Mensagem:</b>\n' + msgEsc + '\n\n<b>Cliente:</b> ' + esc(nome || '-') + '\n<b>E-mail:</b> ' + esc(user.email || '-') + (dono ? ' (convidado da família)' : '') + '\n<b>WhatsApp:</b> ' + esc(zap || '-') + '\n<b>Chave:</b> <code>' + esc(lic.chave) + '</code>' + (painel || wa ? '\n' : '') + (painel ? '\n<a href="' + esc(painel) + '">💬 Responder pelo painel</a>' : '') + (wa ? '\n<a href="' + wa + '">📲 Responder pelo WhatsApp</a>' : '');
  const plain = '🔵 Novo chamado #' + ref + '\n\nAssunto: ' + assunto + '\nMensagem:\n' + mensagem.slice(0, 2500) + '\n\nCliente: ' + (nome || '-') + '\nE-mail: ' + (user.email || '-') + (dono ? ' (convidado da família)' : '') + '\nWhatsApp: ' + (zap || '-') + '\nChave: ' + lic.chave;
  const send = (extra, withTopic = true) => fetch('https://api.telegram.org/bot' + tk + '/sendMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, disable_web_page_preview: true, ...(withTopic && topic ? { message_thread_id: topic } : {}), ...extra }),
  });
  let t = await send({ parse_mode: 'HTML', text: html });
  const erro = t.ok ? '' : (await t.text()).slice(0, 200);
  if (!t.ok) console.log('suporte: telegram HTTP', t.status, erro);
  if (!t.ok && topic && /thread/i.test(erro)) { console.log('ERRO: tópico de suporte ' + topic + ' não encontrado, enviando sem tópico. Confira TG_TOPIC_SUPORTE.'); t = await send({ parse_mode: 'HTML', text: html }, false); }
  if (!t.ok) t = await send({ text: plain });
  if (!t.ok) return json({ error: 'envio' }, 502);
  const ins = await sb('/support_tickets', 'POST', { ref, user_id: user.id, email: user.email || null, assunto, mensagem }, 'return=minimal');
  if (!ins.ok) console.log('suporte: não guardou o chamado, HTTP', ins.status);
  return json({ ok: true, id: ref });
}

/* só administrador passa: quem decide é o banco (is_admin), com o login de quem chamou. Devolve a recusa ou null. */
async function recusaAdmin(req, env, json) {
  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!jwt) return json({ error: 'login' }, 401);
  const r = await fetch(String(env.SUPABASE_URL).trim().replace(/\/+$/, '') + '/rest/v1/rpc/is_admin', { method: 'POST', body: '{}', headers: { apikey: String(env.SUPABASE_SERVICE_KEY).trim(), Authorization: 'Bearer ' + jwt, 'Content-Type': 'application/json' } });
  if (r.status === 401) return json({ error: 'login' }, 401);
  if (!r.ok) throw new Error('is_admin HTTP ' + r.status);
  return (await r.json()) === true ? null : json({ error: 'Esta conta não é de administrador.' }, 403);
}

/* GET: contas que recebem mensagens do bot. POST { id, canal, texto }: guarda a resposta no chamado, onde o cliente a lê.
   Telegram: o bot dos clientes envia daqui. WhatsApp e e-mail: o painel abre o aplicativo com o texto pronto. */
async function handleAdminSuporte(req, env, json) {
  const sb = sbClient(env);
  if (!sb) return json({ error: 'Supabase não configurado no servidor.' }, 503);
  const nao = await recusaAdmin(req, env, json);
  if (nao) return nao;
  const token = String(env.TG_BOT_TOKEN || '').trim();
  if (req.method === 'GET') {
    const r = token ? await sb('/alert_prefs?select=user_id&' + CONECTADOS + '&limit=1000') : null;
    if (r && !r.ok) throw new Error('alert_prefs HTTP ' + r.status);
    return json({ telegram: r ? (await r.json()).map((x) => x.user_id) : [] });
  }
  if (req.method !== 'POST') return json({ error: 'Método não aceito.' }, 405);
  let b; try { b = await req.json(); } catch (e) { b = null; }
  const id = String((b && b.id) || ''), canal = String((b && b.canal) || ''), texto = String((b && b.texto) || '').trim();
  if (!/^[0-9a-zA-Z-]{1,40}$/.test(id) || !['app', 'telegram', 'whatsapp', 'email'].includes(canal)) return json({ error: 'Pedido inválido.' }, 400);
  if (!texto || texto.length > 2000) return json({ error: 'Escreva a resposta, com até 2.000 letras.' }, 400);
  const tr = await sb('/support_tickets?select=ref,user_id,assunto,respostas&id=eq.' + id);
  if (!tr.ok) {
    const e = await tr.json().catch(() => ({}));
    if (e.code === '42703') return json({ error: 'Falta rodar o arquivo suporte.sql no Supabase.' }, 409);   /* coluna não existe */
    throw new Error('support_tickets HTTP ' + tr.status);
  }
  const t = (await tr.json())[0];
  if (!t) return json({ error: 'Chamado não encontrado.' }, 404);
  if (canal === 'telegram') {
    const pr = token && t.user_id ? await sb('/alert_prefs?select=chat_id&' + CONECTADOS + '&user_id=eq.' + t.user_id + '&limit=1') : null;
    const p = pr && pr.ok ? (await pr.json())[0] : null;
    if (!p) return json({ error: 'Este cliente não conectou o Telegram.' }, 409);
    const titulo = lerChamado(t).titulo;
    const st = await tgSend(token, p.chat_id, '💬 <b>Resposta do suporte — Fine Gestor</b>\nChamado #' + esc(t.ref) + ': ' + esc(titulo) + '\n\n' + esc(texto) + '\n\n<i>Este robô não lê respostas. Para falar com a gente, abra Suporte no programa.</i>');
    if (st !== 200) { console.log('resposta do suporte: Telegram HTTP', st); return json({ error: st === 403 ? 'O cliente bloqueou o robô no Telegram.' : 'O Telegram não aceitou a mensagem.' }, 502); }
  }
  const agora = new Date().toISOString();   /* chamado continua aberto até o administrador finalizar com a solução; sugestão respondida está concluída */
  const resposta = { id: crypto.randomUUID(), canal, texto, em: agora };
  const up = await sb('/support_tickets?select=id&id=eq.' + id, 'PATCH', { respostas: [...(Array.isArray(t.respostas) ? t.respostas : []), resposta], ...(lerChamado(t).tipo ? { atendido_em: agora } : {}) }, 'return=representation').catch(() => null);
  if (!up || !up.ok || !(await up.json()).length) {
    console.log('ERRO: resposta do suporte não guardada, HTTP', up && up.status);
    return json({ error: canal === 'telegram' ? 'A mensagem saiu no Telegram, mas não ficou guardada no chamado.' : 'A resposta não foi guardada. Tente de novo.' }, 502);
  }
  return json({ ok: true, resposta });
}

async function notify(id, env) {
  try { await notifyInner(id, env); } catch (e) { console.log('ERRO no aviso:', e && e.message ? e.message : String(e)); }
}

const enc = (t) => encodeURIComponent(t).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; /* sem O, I, 0 e 1, para não confundir */
function genKey() {
  const b = crypto.getRandomValues(new Uint8Array(12));
  const c = Array.from(b, (x) => KEY_ALPHABET[x % 32]).join('');
  return 'FG-' + c.slice(0, 4) + '-' + c.slice(4, 8) + '-' + c.slice(8);
}

/* cliente do Supabase com a chave de serviço (só existe aqui no servidor) */
function sbClient(env) {
  if (!(env.SUPABASE_URL && env.SUPABASE_SERVICE_KEY)) return null;
  const base = String(env.SUPABASE_URL).trim().replace(/\/+$/, '') + '/rest/v1';
  const k = String(env.SUPABASE_SERVICE_KEY).trim();
  return (path, method, body, prefer) => fetch(base + path, {
    method: method || 'GET',
    headers: { apikey: k, Authorization: 'Bearer ' + k, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
}
/* histórico para o painel de administração (nunca derruba o fluxo principal) */
const logEvent = (sb, order_id, kind, detail) =>
  sb('/events', 'POST', { order_id, kind, detail: String(detail || '').slice(0, 300) }, 'return=minimal').catch(() => {});

/* grava o pedido e cria (uma única vez) a licença desse pedido */
async function ensureLicense(env, order) {
  const sb = sbClient(env);
  const find = async () => {
    const r = await sb('/licenses?select=chave&order_id=eq.' + encodeURIComponent(order.id) + '&limit=1');
    if (!r.ok) throw new Error('consulta de licença HTTP ' + r.status);
    const j = await r.json();
    return j && j[0] ? j[0].chave : null;
  };
  const had = await find();
  if (had) return { chave: had, nova: false };   /* já liberado: não mexe no pedido, que pode ter sido reembolsado depois */
  await gravarPedido(sb, { id: order.id, nome: order.nome, email: order.email, whatsapp: order.whatsapp, valor: order.valor, forma: order.forma, status: 'pago', documento: order.documento }, 'merge-duplicates');
  for (let i = 0; i < 3; i++) {
    const chave = genKey();
    const r = await sb('/licenses', 'POST', { chave, order_id: order.id, email: order.email, nome: order.nome }, 'return=representation');
    if (r.ok) { await logEvent(sb, order.id, 'pago', 'R$ ' + order.valor + ' · ' + order.forma); await logEvent(sb, order.id, 'licenca_criada', chave); return { chave, nova: true }; }
    const again = await find();            /* outra chamada criou ao mesmo tempo */
    if (again) return { chave: again, nova: false };
    if (r.status !== 409) throw new Error('criar licença HTTP ' + r.status);
  }
  throw new Error('não foi possível criar a licença');
}

async function notifyInner(id, env) {
  const r = await mpFetch(env, '/v1/orders/' + id);
  const d = await r.json();
  const pay0 = (((d.transactions || {}).payments || [])[0]) || {};
  console.log('webhook', id, 'GET order HTTP', r.status, 'status', d.status, 'pagamento', pay0.status);
  const paid = d.status === 'processed' || pay0.status === 'processed' || d.status_detail === 'accredited';
  if (!paid) {
    if (['failed', 'canceled', 'expired'].includes(d.status)) {
      const sbc = sbClient(env);
      if (sbc) {
        const pr = await sbc('/orders?id=eq.' + encodeURIComponent(d.id) + '&status=eq.aguardando', 'PATCH', { status: 'cancelado' }, 'return=minimal');
        console.log('pedido marcado como cancelado', d.status, 'HTTP', pr.status);
        await logEvent(sbc, d.id, 'cancelado', d.status + (d.status_detail ? ' · ' + d.status_detail : ''));
      }
    }
    return;
  }
  const pm = pay0.payment_method || {};
  const who = String(d.description || '').split(' | ').slice(1);
  const nome = who[0] || '', email = who[1] || '', zap = (who[2] || '').replace(/\D/g, '');

  const venda = { id: d.id, nome, email, whatsapp: zap, valor: Number(d.total_amount), forma: pm.id || '', documento: soNum((((d.payer || {}).identification) || {}).number).slice(0, 14), gateway: 'Mercado Pago' };
  let lic = null;
  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_KEY) {
    try {
      lic = await ensureLicense(env, venda);
      console.log('licença', lic.nova ? 'criada' : 'já existia');
      if (!lic.nova) return;               /* já foi avisado antes: não repete */
    } catch (e) { console.log('ERRO licença:', msgErro(e)); }
  } else if (env.SEEN) {
    if (await env.SEEN.get(id)) return; await env.SEEN.put(id, '1', { expirationTtl: 60 * 60 * 24 * 90 });
  }

  await alertarVenda(env, venda, lic);
}

/* mensagem simples no tópico Pagamentos do grupo do dono */
async function avisoPagamentos(env, html) {
  const tk = String(env.TG_TOKEN || '').trim(), chat = String(env.TG_CHAT || '').trim(), topic = Number(String(env.TG_TOPIC || '').trim()) || 0;
  if (!tk || !chat) return;
  const r = await fetch('https://api.telegram.org/bot' + tk + '/sendMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, ...(topic ? { message_thread_id: topic } : {}), text: html, parse_mode: 'HTML' }),
  }).catch((e) => { console.log('aviso pagamentos: erro', msgErro(e)); });
  if (r && !r.ok) console.log('aviso pagamentos: Telegram HTTP', r.status);
}

/* avisa o dono da venda aprovada, já com o link para enviar a chave ao cliente */
async function alertarVenda(env, venda, lic) {
  const tgToken = String(env.TG_TOKEN || '').trim(), tgChat = String(env.TG_CHAT || '').trim(), topic = String(env.NTFY_TOPIC || '').trim();
  if (!(tgToken && tgChat) && !topic) { console.log('ERRO: nenhum canal de alerta configurado (TG_TOKEN e TG_CHAT, ou NTFY_TOPIC)'); return; }
  const { nome, email, whatsapp: zap } = venda;
  const dados = 'Nome: ' + (nome || '-') + '\nE-mail: ' + (email || '-') + '\nWhatsApp: ' + (zap || '-') +
    '\nValor: R$ ' + venda.valor.toFixed(2) + '\nForma: ' + (venda.forma || '-') + '\nRecebido por: ' + venda.gateway + '\nPedido: ' + venda.id + '\n\n';
  let msg = dados, html = esc(dados);
  if (lic) {
    const app = String(env.APP_URL || 'https://pjmworkssaas.github.io/PJM-Finan-as/').trim();
    const texto = 'Olá' + (nome ? ', ' + nome.split(' ')[0] : '') + '! Seu pagamento do Fine Gestor foi confirmado ✅\n\nSua chave de ativação: ' + lic.chave +
      '\n\nComo começar:\n1. Acesse ' + app + '\n2. Crie sua conta (e-mail e senha)\n3. Digite a chave quando o programa pedir\n\nQualquer dúvida, é só responder esta mensagem.';
    const wa = zap ? 'https://wa.me/' + zap + '?text=' + enc(texto) : '';
    msg += '🔑 Chave: ' + lic.chave + '\n\n' + (wa ? 'Enviar ao cliente pelo WhatsApp:\n' + wa : 'Cliente sem WhatsApp informado: envie a chave por e-mail.');
    html += '🔑 Chave: <code>' + esc(lic.chave) + '</code>\n\n' + (wa ? '<a href="' + wa + '">📲 Enviar a chave ao cliente pelo WhatsApp</a>' : 'Cliente sem WhatsApp informado: envie a chave por e-mail.');
  } else {
    msg += 'Gere a chave e envie ao cliente.'; html += 'Gere a chave e envie ao cliente.';
  }
  const tgTopic = Number(String(env.TG_TOPIC || '').trim()) || 0;   /* ID do tópico do grupo; vazio = envia direto ao chat */
  if (String(env.TG_TOPIC || '').trim() && !tgTopic) console.log('AVISO: TG_TOPIC precisa ser um número; ignorado');
  console.log('enviando alerta · telegram:', !!(tgToken && tgChat), '· tópico:', tgTopic || 'nenhum', '· ntfy:', !!topic, '· chave:', !!lic);
  if (tgToken && tgChat) {
    const send = (extra, withTopic = true) => fetch('https://api.telegram.org/bot' + tgToken + '/sendMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: tgChat, disable_web_page_preview: true, ...(withTopic && tgTopic ? { message_thread_id: tgTopic } : {}), ...extra }),
    });
    try {
      let t = await send({ parse_mode: 'HTML', text: '💰 <b>Venda aprovada - Fine Gestor</b>\n\n' + html });
      const erro = t.ok ? '' : (await t.text()).slice(0, 200);
      console.log('telegram HTTP', t.status, erro);
      /* tópico errado ou apagado: a venda não pode se perder, então vai para o chat geral do grupo e o log avisa */
      if (!t.ok && tgTopic && /thread/i.test(erro)) { console.log('ERRO: tópico ' + tgTopic + ' não encontrado, enviando sem tópico. Confira TG_TOPIC.'); t = await send({ parse_mode: 'HTML', text: '💰 <b>Venda aprovada - Fine Gestor</b>\n\n' + html }, false); console.log('telegram sem tópico HTTP', t.status); }
      if (!t.ok) { t = await send({ text: '💰 Venda aprovada - Fine Gestor\n\n' + msg }); console.log('telegram texto puro HTTP', t.status); }
      if (t.ok) return;
    } catch (e) { console.log('ERRO telegram:', e && e.message ? e.message : String(e)); }
  }
  if (topic) {
    const n = await fetch('https://ntfy.sh/' + topic, { method: 'POST', headers: { Title: 'Venda aprovada - Fine Gestor', Tags: 'moneybag' }, body: msg });
    console.log('ntfy HTTP', n.status);
  }
}

/* ---------- Central PJM (administrador principal) ----------
   Kit de conexão: igual ao dos outros programas da PJM (kit-conexao/central-kit.ts), sem os tipos. Não altere aqui.
   O administrador gera um código (15 minutos, uma vez) no painel, cola na Central e ela recebe uma chave só deste programa.
   Todo pedido da Central vem assinado com essa chave. Tabelas em central.sql. */
const { criarConexaoCentral, CentralErro } = (() => {
  const VALIDADE_CODIGO_MS = 15 * 60_000;
  const JANELA_SEGUNDOS = 300;
  const LIMITE_CORPO = 20_000;
  const VERSAO_CENTRAL = 1;
  /** Erro com mensagem que pode ser mostrada na Central. */
  class CentralErro extends Error {
      status;
      constructor(message, status = 400) {
          super(message);
          this.status = status;
      }
  }
  const te = new TextEncoder();
  const hex = (b) => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
  const deHex = (s) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
  const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", te.encode(s)));
  const b64url = (s) => btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const responder = (dados, status = 200) => new Response(JSON.stringify(dados), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
  function criarConexaoCentral(op) {
      const cofre = async () => {
          if (String(op.segredo ?? "").length < 32)
              throw new CentralErro("Falta configurar o segredo do servidor (32 caracteres ou mais).", 503);
          return crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", te.encode(`central-pjm:${op.segredo}`)), "AES-GCM", false, ["encrypt", "decrypt"]);
      };
      const cifrar = async (texto) => {
          const iv = crypto.getRandomValues(new Uint8Array(12));
          return `${hex(iv)}:${hex(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await cofre(), te.encode(texto)))}`;
      };
      const decifrar = async (guardado) => {
          const [iv, dados] = guardado.split(":");
          const k = await cofre();
          try {
              return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: deHex(iv) }, k, deHex(dados)));
          }
          catch {
              throw new CentralErro("A ligação deste programa precisa ser refeita. Gere outro código.", 401);
          }
      };
      async function parear(request) {
          const corpo = (await request.text()).slice(0, 2000);
          let d = {};
          try {
              d = JSON.parse(corpo);
          }
          catch { /* tratado abaixo */ }
          const codigo = String(d.codigo ?? "");
          const recusar = () => new CentralErro("Código inválido, vencido ou já usado. Gere outro no programa.", 401);
          if (!/^[0-9a-f]{64}$/.test(codigo))
              throw recusar();
          const hash = await sha256(codigo);
          const agora = Date.now();
          if (d.confirmar !== true) {
              // Só confere, sem gastar: a Central mostra o nome do programa antes de confirmar.
              const c = await op.armazem.ler();
              if (!c?.codigo_hash || c.codigo_hash !== hash || Number(c.codigo_expira) <= agora)
                  throw recusar();
              return responder({ ok: true, versao: VERSAO_CENTRAL, programa: op.programa });
          }
          const chave = hex(crypto.getRandomValues(new Uint8Array(32)));
          if (!(await op.armazem.conectar(hash, agora, await cifrar(chave), String(d.central ?? "").slice(0, 200), new Date(agora).toISOString())))
              throw recusar();
          return responder({ ok: true, versao: VERSAO_CENTRAL, programa: op.programa, chave });
      }
      async function conferir(request) {
          const negar = () => new CentralErro("Pedido não autorizado.", 401);
          const tempo = request.headers.get("x-central-tempo") ?? "";
          const pedido = request.headers.get("x-central-pedido") ?? "";
          const assinatura = request.headers.get("x-central-assinatura") ?? "";
          if (!/^\d{10}$/.test(tempo) || !/^[0-9a-f-]{36}$/.test(pedido) || !/^[0-9a-f]{64}$/.test(assinatura))
              throw negar();
          if (Math.abs(Date.now() / 1000 - Number(tempo)) > JANELA_SEGUNDOS)
              throw negar();
          const guardada = (await op.armazem.ler())?.chave;
          if (!guardada)
              throw new CentralErro("Este programa desligou a ligação com a Central.", 401);
          const corpo = request.method === "GET" ? "" : await request.text();
          if (corpo.length > LIMITE_CORPO)
              throw new CentralErro("Pedido grande demais.", 413);
          const mensagem = ["central-pjm", request.method, tempo, pedido, await sha256(corpo)].join("\n");
          const k = await crypto.subtle.importKey("raw", te.encode(await decifrar(guardada)), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
          // crypto.subtle.verify compara em tempo constante.
          if (!(await crypto.subtle.verify("HMAC", k, deHex(assinatura), te.encode(mensagem))))
              throw negar();
          return { corpo, pedido };
      }
      return {
          /** Gera o código que o administrador cola na Central. `endereco` é a URL completa da rota da Central neste programa. */
          async gerarCodigo(endereco) {
              await cofre();
              const url = new URL(endereco);
              if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname))
                  throw new CentralErro("O endereço do programa precisa ser https.", 503);
              const codigo = hex(crypto.getRandomValues(new Uint8Array(32)));
              const expira = Date.now() + VALIDADE_CODIGO_MS;
              await op.armazem.guardarCodigo(await sha256(codigo), expira);
              return { codigo: `CPJM-${b64url(JSON.stringify([url.href, codigo]))}`, expiraEm: new Date(expira).toISOString() };
          },
          async situacao() {
              const c = await op.armazem.ler();
              return { conectado: Boolean(c?.chave), central: c?.chave ? c.central : null, conectadoEm: c?.chave ? c.conectado_em : null, codigoAteh: c?.codigo_hash && Number(c.codigo_expira) > Date.now() ? new Date(Number(c.codigo_expira)).toISOString() : null };
          },
          desligar: () => op.armazem.desligar(),
          /** Atende a rota da Central: GET (retrato), POST (ordem) e POST com x-central-conectar (troca do código). */
          async atender(request) {
              try {
                  if (request.method === "POST" && request.headers.get("x-central-conectar"))
                      return await parear(request);
                  if (request.method !== "GET" && request.method !== "POST")
                      throw new CentralErro("Método não aceito.", 405);
                  const { corpo, pedido } = await conferir(request);
                  if (request.method === "GET") {
                      return responder({
                          manutencao: false, resumo: {}, clientes: [], cobrancas: [], notas: [], notasAviso: "", cancelamentos: [], opinioes: [], chamados: [], acessos: [], avisos: [], pendencias: [],
                          ...(await op.retrato()),
                          ok: true, versao: VERSAO_CENTRAL, geradoEm: new Date().toISOString(), acoes: Object.keys(op.acoes),
                      });
                  }
                  let dados;
                  try {
                      dados = JSON.parse(corpo);
                  }
                  catch {
                      throw new CentralErro("Pedido inválido.");
                  }
                  if (!(await op.armazem.usarPedido(pedido, Date.now())))
                      throw new CentralErro("Este pedido já foi recebido.", 409);
                  const acao = String(dados.acao ?? "");
                  if (acao === "desconectar") {
                      await op.armazem.desligar();
                      return responder({ ok: true, mensagem: "Ligação encerrada." });
                  }
                  if (!Object.hasOwn(op.acoes, acao))
                      throw new CentralErro("Este programa não aceita essa ação.");
                  const operador = `central:${String(dados.operador ?? "").trim().toLowerCase().slice(0, 160)}`;
                  return responder({ ok: true, mensagem: await op.acoes[acao](dados, { operador, pedido, request }) });
              }
              catch (erro) {
                  if (erro instanceof CentralErro)
                      return responder({ ok: false, erro: erro.message }, erro.status);
                  console.error("Falha na conexão com a Central", erro instanceof Error ? erro.message : erro);
                  // "incerto": a ação pode ter começado; a Central pede para conferir antes de repetir.
                  return responder({ ok: false, incerto: true, erro: `O ${op.programa.nome} não conseguiu concluir o pedido.` }, 500);
              }
          },
      };
  }
  return { criarConexaoCentral, CentralErro };
})();

/* onde a conexão fica guardada: duas tabelas que só o servidor acessa */
async function sbOk(resposta) {
  const r = await resposta;
  if (r.ok) { const t = await r.text(); return t ? JSON.parse(t) : []; }
  const t = (await r.text()).slice(0, 300);
  if (/central_(conexao|pedidos)/.test(t) && (r.status === 404 || /42P01|42501|PGRST205/.test(t))) throw new CentralErro('Falta criar as tabelas da Central no banco (arquivo central.sql).', 503);
  throw new Error('Supabase HTTP ' + r.status + ' ' + t.slice(0, 120));
}
function armazemCentral(sb) {
  return {
    ler: async () => (await sbOk(sb('/central_conexao?select=codigo_hash,codigo_expira,chave,central,conectado_em&id=eq.1')))[0] || null,
    guardarCodigo: async (codigo_hash, codigo_expira) => { await sbOk(sb('/central_conexao', 'POST', { id: 1, codigo_hash, codigo_expira }, 'resolution=merge-duplicates,return=minimal')); },
    /* o filtro pelo código faz só uma troca valer, mesmo com dois pedidos ao mesmo tempo */
    conectar: async (hash, agora, chave, central, conectado_em) => (await sbOk(sb('/central_conexao?id=eq.1&codigo_hash=eq.' + hash + '&codigo_expira=gt.' + agora, 'PATCH', { chave, central, conectado_em, codigo_hash: null, codigo_expira: null }, 'return=representation'))).length > 0,
    desligar: async () => { await sbOk(sb('/central_conexao?id=eq.1', 'DELETE', null, 'return=minimal')); },
    usarPedido: async (id, em) => {
      await sbOk(sb('/central_pedidos?em=lt.' + (em - 86400000), 'DELETE', null, 'return=minimal'));
      const r = await sb('/central_pedidos', 'POST', { id, em }, 'return=minimal');
      if (r.status === 409) return false;
      await sbOk(r); return true;
    },
  };
}

/* o Supabase devolve no máximo 1000 linhas por vez */
async function tudoSb(sb, path) {
  const out = [];
  for (let i = 0; i < 5; i++) { const p = await sbOk(sb(path + '&limit=1000&offset=' + out.length)); out.push(...p); if (p.length < 1000) break; }
  return out;
}
const COBRANCA = { pago: 'pago', aguardando: 'pendente', cancelado: 'cancelado', reembolsado: 'devolvido' };
const centavos = (v) => Math.round(Number(v || 0) * 100);
const meioPago = (o) => { const f = String(o.forma || '').toLowerCase(); return (ASAAS_ID.test(o.id) ? 'Asaas' : 'Mercado Pago') + ', ' + (f === 'pix' ? 'Pix' : /bol/.test(f) ? 'boleto' : 'cartão'); };
function lerChamado(t) {   /* o programa manda o tipo no começo do assunto */
  const a = String(t.assunto || ''), n = /^\[Avaliação\] ([1-5]) de 5/.exec(a);
  const tipo = /^\[Sugestão\]/.test(a) ? 'Sugestão' : /^\[Avaliação\]/.test(a) ? 'Avaliação' : /^\[Atendimento\]/.test(a) ? 'Nota do atendimento' : '';
  return { tipo, nota: n ? Number(n[1]) : null, titulo: a.replace(/^\[(Sugestão|Avaliação|Atendimento)\]\s*/, '') };
}

/* o que a Central vê. Nunca envia os lançamentos financeiros dos clientes, CPF/CNPJ, WhatsApp nem chaves de ativação. */
async function retratoCentral(env, sb) {
  const pendencias = [];
  const opcional = (nome, p) => p.catch((e) => { console.log('Central:', nome, msgErro(e)); pendencias.push(nome); return []; });
  const contas = async () => {
    const k = String(env.SUPABASE_SERVICE_KEY).trim();
    const r = await fetch(String(env.SUPABASE_URL).trim().replace(/\/+$/, '') + '/auth/v1/admin/users?page=1&per_page=1000', { headers: { apikey: k, Authorization: 'Bearer ' + k } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return (await r.json()).users || [];
  };
  const [pedidos, licencas, eventos, chamados, usuarios] = await Promise.all([
    tudoSb(sb, '/orders?select=*&order=created_at.desc,id.desc'),
    tudoSb(sb, '/licenses?select=*&order=created_at.desc,id.desc'),
    tudoSb(sb, '/events?select=order_id,kind,at&kind=in.(pago,reembolsado)&order=at.desc'),
    opcional('support_tickets', sbOk(sb('/support_tickets?select=id,email,assunto,mensagem,created_at,atendido_em,respostas&order=created_at.desc&limit=300'))),
    opcional('contas de acesso', contas()),
  ]);
  const quando = { pago: new Map(), reembolsado: new Map() };
  for (const e of eventos) if (e.order_id) quando[e.kind].set(e.order_id, e.at);   /* vem do mais novo ao mais antigo: fica o primeiro */
  const pedido = new Map(pedidos.map((o) => [o.id, o])), conta = new Map(usuarios.map((u) => [u.id, u]));
  const pagoEm = (o) => (['pago', 'reembolsado'].includes(o.status) ? quando.pago.get(o.id) || o.created_at : null);
  const nome = (x) => x.nome || x.email || 'Sem nome';
  const pagos = pedidos.filter((o) => o.status === 'pago'), mes = Date.now() - 30 * 86400000;
  const semNota = pagos.filter((o) => (o.nf_status || 'pendente') === 'pendente').length;
  const lidos = chamados.map((t) => ({ ...t, ...lerChamado(t) }));
  return {
    resumo: { contas: licencas.length, recebido30: pagos.filter((o) => Date.parse(pagoEm(o)) >= mes).reduce((s, o) => s + centavos(o.valor), 0) },
    clientes: licencas.map((l) => {
      const o = pedido.get(l.order_id), u = conta.get(l.user_id);
      return {
        id: 'licenca:' + l.id, tipo: o ? 'Cliente' : 'Licença manual', nome: (o && o.nome) || nome(l), email: (u && u.email) || l.email || (o && o.email) || '', local: '', plano: 'licença única',
        situacao: l.status === 'ativa' ? 'ativo' : l.status !== 'cancelada' ? 'pendente' : o && o.status === 'reembolsado' ? 'cancelado' : 'bloqueado',
        desde: l.created_at, visto: (u && u.last_sign_in_at) || null, protegido: false, falhas: 0, travada: false,
      };
    }),
    cobrancas: pedidos.slice(0, 300).map((o) => ({ id: o.id, cliente: nome(o), descricao: 'Licença de uso', meio: meioPago(o), centavos: centavos(o.valor), situacao: COBRANCA[o.status] || 'pendente', criado: o.created_at, pago: pagoEm(o) })),
    notas: pedidos.filter((o) => o.nf_status === 'emitida').slice(0, 200).map((o) => ({ id: 'nota:' + o.id, cliente: nome(o), centavos: centavos(o.valor), situacao: 'emitida', numero: o.nf_numero || '', data: o.nf_data || null })),
    notasAviso: semNota ? (semNota === 1 ? '1 venda paga ainda está' : semNota + ' vendas pagas ainda estão') + ' sem nota registrada. Registre no painel do Fine Gestor.' : '',
    cancelamentos: pedidos.filter((o) => o.status === 'reembolsado').map((o) => ({ id: o.id, cliente: nome(o), plano: 'licença única (reembolso)', pedidoEm: quando.reembolsado.get(o.id) || o.created_at, acessoAte: null, concluido: true })),
    opinioes: lidos.filter((t) => t.tipo).slice(0, 100).map((t) => ({ id: String(t.id), cliente: t.email || 'Cliente', tipo: t.tipo, titulo: t.titulo, texto: t.mensagem || '', nota: t.nota, situacao: t.atendido_em ? 'concluida' : 'nova', em: t.created_at })),
    chamados: lidos.filter((t) => !t.tipo && !t.atendido_em).slice(0, 100).map((t) => ({ id: String(t.id), cliente: t.email || 'Cliente', assunto: t.titulo, prioridade: 'normal', em: t.created_at, esperaResposta: !(t.respostas || []).length })),
    /* o programa só guarda o último acesso de cada conta, sem aparelho nem rede */
    acessos: usuarios.filter((u) => u.last_sign_in_at).sort((a, b) => Date.parse(b.last_sign_in_at) - Date.parse(a.last_sign_in_at)).slice(0, 100).map((u) => ({ id: u.id, email: u.email || '', rede: '', aparelho: '', evento: 'login', em: u.last_sign_in_at })),
    pendencias,
  };
}

/* ordens aceitas. Seguem as mesmas regras dos botões do painel e ficam em Atividades. */
function acoesCentral(sb) {
  const licenca = async (alvo) => {
    const id = (/^licenca:([0-9a-zA-Z-]{1,40})$/.exec(String(alvo || '')) || [])[1];
    const l = id ? (await sbOk(sb('/licenses?select=id,chave,status,user_id,order_id&id=eq.' + id)))[0] : null;
    if (!l) throw new CentralErro('Licença não encontrada no Fine Gestor.', 404);
    return l;
  };
  /* só muda se a situação ainda for a que foi lida */
  const mudar = async (l, status, kind, detail) => {
    const r = await sbOk(sb('/licenses?select=id&id=eq.' + l.id + '&status=eq.' + l.status, 'PATCH', { status }, 'return=representation'));
    if (!r.length) throw new CentralErro('A licença mudou agora há pouco. Atualize a Central e tente de novo.', 409);
    const ev = await sb('/events', 'POST', { order_id: l.order_id || null, license_id: l.id, kind, detail: detail.slice(0, 300) }, 'return=minimal').catch(() => null);
    if (!ev || !ev.ok) console.log('ERRO: ação da Central não registrada em Atividades', kind);
  };
  return {
    bloquear: async (d, c) => {
      const l = await licenca(d.alvo), motivo = String(d.motivo || '').trim();
      if (l.status === 'cancelada') throw new CentralErro('Esta licença já está desativada.', 409);
      await mudar(l, 'cancelada', 'desativada', 'pela Central (' + c.operador.replace('central:', '') + ')' + (motivo ? ' · ' + motivo : ''));
      return 'Licença desativada. O acesso é bloqueado na próxima verificação online do cliente.';
    },
    ativar: async (d, c) => {
      const l = await licenca(d.alvo);
      if (l.status !== 'cancelada') throw new CentralErro('Esta licença já está liberada.', 409);
      const o = l.order_id ? (await sbOk(sb('/orders?select=status&id=eq.' + encodeURIComponent(l.order_id))))[0] : null;
      if (o && o.status === 'reembolsado') throw new CentralErro('Esta venda foi reembolsada, então a licença não pode ser reativada.', 409);
      await mudar(l, l.user_id ? 'ativa' : 'disponivel', 'reativada', 'pela Central (' + c.operador.replace('central:', '') + ')');
      return l.user_id ? 'Licença reativada.' : 'Licença liberada. O cliente ainda precisa digitar a chave.';
    },
    sugestao: async (d) => {
      if (d.situacao !== 'concluida') throw new CentralErro('No Fine Gestor, avaliações e sugestões só podem ser marcadas como Concluída.');
      if (!/^[0-9a-zA-Z-]{1,40}$/.test(String(d.alvo || ''))) throw new CentralErro('Item não encontrado.', 404);
      const r = await sbOk(sb('/support_tickets?select=id&id=eq.' + d.alvo, 'PATCH', { atendido_em: new Date().toISOString() }, 'return=representation'));
      if (!r.length) throw new CentralErro('Item não encontrado.', 404);
      return 'Marcada como concluída.';
    },
  };
}
function conexaoCentral(env) {
  const sb = sbClient(env);
  if (!sb) throw new CentralErro('Supabase não configurado no servidor.', 503);
  return criarConexaoCentral({
    programa: { id: 'financas', nome: 'Fine Gestor', cor: '#0a7150' },
    armazem: armazemCentral(sb),
    segredo: String(env.SUPABASE_SERVICE_KEY).trim(),   /* só cifra a chave guardada; se trocar esta chave, conecte de novo */
    retrato: () => retratoCentral(env, sb),
    acoes: acoesCentral(sb),
  });
}
/* tela Central PJM do painel: ver a situação, gerar o código e desligar. Só para administrador. */
async function handleAdminCentral(req, env, json, origem) {
  try {
    const con = conexaoCentral(env);
    const nao = await recusaAdmin(req, env, json);
    if (nao) return nao;
    if (req.method === 'GET') return json(await con.situacao());
    if (req.method === 'POST') return json(await con.gerarCodigo(origem + '/api/central'));
    if (req.method === 'DELETE') { await con.desligar(); return json({ ok: true }); }
    return json({ error: 'Método não aceito.' }, 405);
  } catch (e) {
    if (e instanceof CentralErro) return json({ error: e.message }, e.status);
    throw e;
  }
}
