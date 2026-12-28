import {intakeReviewMarkup} from './intake-review.js';
// Local review patch. This display guard does not create requests or write CRM data.
const LAMA_INTAKE_BUSINESS_ID='766f9317-97e4-43e8-aea0-ff8d7e318edc';
const validTime=value=>value?Date.parse(value):NaN;
export function intakeDisplayRow(row){
  if(row.business_id!==LAMA_INTAKE_BUSINESS_ID||row.sin_panel) return row;
  const analyzed=validTime(row.analyzed_through_message_at);
  const source=validTime(row.source_last_message_at);
  const latest=validTime(row.last_activity_at);
  const confidence=Number(row.confidence);
  const current=row.analysis_state==='ready' && row.needs_refresh===false &&
    Number.isFinite(validTime(row.last_analyzed_at)) && Number.isFinite(analyzed) &&
    Number.isFinite(source) && analyzed>=source &&
    (!row.last_activity_at || (Number.isFinite(latest) && analyzed>=latest)) &&
    Number.isFinite(confidence) && confidence>0 && confidence<=1;
  if(current) return {...row,intake_display_pending:false};
  return {...row,
    intake_display_pending:true,
    intent_key:null,intent_label:'Solicitud por revisar',commercial_stage:'Sin verificar',
    priority:null,confidence:null,request_summary:null,summary_md:null,context_md:null,
    extracted_data:{},products:[],missing_data:[],objections:[],unresolved_questions:[],
    next_action:'Revisar los mensajes de la solicitud actual',next_apparatus_key:null,
    suggested_apparatus_id:null,suggested_apparatus_name:null,suggested_apparatus_kind:null,
    suggested_apparatus_mode:null,suggested_apparatus_status:null,
    attention_state:row.analysis_state==='manual_review'?'requiere_humano':
      row.analysis_state==='error'?'error':'entendiendo'
  };
}

const esc = (v='') => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

const dateLabel = v => {
  if(!v) return '—';
  const d=new Date(v);
  if(Number.isNaN(d.getTime())) return '—';
  const now=Date.now(), diff=now-d.getTime();
  if(diff<60000) return 'Ahora';
  if(diff<3600000) return 'Hace '+Math.max(1,Math.round(diff/60000))+' min';
  if(diff<86400000) return 'Hace '+Math.round(diff/3600000)+' h';
  return d.toLocaleDateString('es-CL',{day:'2-digit',month:'short'});
};

const attentionLabels={
  por_responder:'Por responder',
  entendiendo:'Entendiendo',
  listo_para_resolver:'Listo para resolver',
  requiere_humano:'Requiere humano',
  esperando_cliente:'Esperando cliente',
  seguimiento:'Seguimiento',
  error:'Error'
};

const intentLabels={
  commercial_inquiry:'Consulta comercial',
  payment_or_confirmation:'Pago / confirmación',
  operation_request:'Operación',
  supplier_or_operator:'Proveedor / operador',
  post_sale:'Postventa',
  general_contact:'Contacto general'
};

function arr(value){
  if(Array.isArray(value)) return value;
  if(value && typeof value==='object') return Object.entries(value).filter(([,v])=>v!==null&&v!==''&&v!==false).map(([k,v])=>({key:k,value:v}));
  return [];
}
function textOf(v){
  if(v===null||v===undefined) return '';
  if(typeof v==='string') return v;
  if(typeof v==='number'||typeof v==='boolean') return String(v);
  return JSON.stringify(v);
}
function normalizeMessages(payload){
  const list=Array.isArray(payload)?payload:(payload?.data||payload?.messages||[]);
  if(!Array.isArray(list)) return [];
  return list.map(m=>({
    outgoing:Boolean(m.outgoing??m.isOutgoing??m.fromMe??(m.direction==='outgoing')),
    text:m.text||m.message||m.content||m.body||'[Adjunto]',
    date:m.createdAt||m.createdTime||m.timestamp||m.sentAt||m.platform_created_at||m.created_at||null
  })).sort((a,b)=>new Date(a.date||0)-new Date(b.date||0));
}
function platformMark(platform=''){
  const p=String(platform).toLowerCase();
  return p==='whatsapp'?'WA':p==='instagram'?'IG':p==='facebook'?'FB':p==='tiktok'?'TT':p.slice(0,2).toUpperCase()||'RR';
}
function statusFromWorkspace(state,row){
  const external=row.external_conversation_id;
  const saved=state.workspace?.ui_state?.conversation_status?.[external];
  if(saved) return saved;
  if(row.attention_state==='por_responder') return 'pending';
  if(row.source_status==='closed'||row.attention_state==='esperando_cliente') return 'resolved';
  return 'open';
}
function statusLabel(status){
  return ({pending:'Por responder',open:'En curso',resolved:'Resuelta'})[status]||status;
}
function chips(values=[],kind=''){
  const list=arr(values).slice(0,6);
  return list.map(v=>{
    const label=typeof v==='object' && v && 'key' in v ? (v.key+': '+textOf(v.value)) : textOf(v);
    return '<span class="ce-chip '+kind+'">'+esc(label)+'</span>';
  }).join('');
}
/* Numeración por ingreso y tipo de contacto: se leen de link_rrss_conversations (state.persistentConversations)
   y se cruzan con la fila de la bandeja por conversation_id. No se inventa nada si falta el dato. */
const TIPOS=[['lead','Lead'],['cliente','Cliente'],['proveedor','Proveedor'],['vendedor','Vendedor'],['desconocido','Desconocido']];
const tipoLabel=t=>{const hit=TIPOS.find(x=>x[0]===String(t||''));return hit?hit[1]:'';};
function conversationExtras(state){
  const map=new Map();
  for(const c of (state.persistentConversations||[])) map.set(String(c.id),c);
  return map;
}
function withExtras(state,rows){
  const map=conversationExtras(state);
  return rows.map(r=>{
    const c=map.get(String(r.conversation_id));
    const numero=r.numero_ingreso??c?.numero_ingreso??null;
    const tipo=r.tipo??c?.tipo??null;
    return {...r,numero_ingreso:numero===null||numero===undefined?null:Number(numero),tipo:tipo||null,
      tipo_marcado_por:c?.tipo_marcado_por||null,tipo_marcado_at:c?.tipo_marcado_at||null};
  });
}
function orderByIngreso(rows){
  return rows.slice().sort((a,b)=>{
    const na=Number(a.numero_ingreso),nb=Number(b.numero_ingreso);
    const va=Number.isFinite(na)&&na>0,vb=Number.isFinite(nb)&&nb>0;
    if(va&&vb) return na-nb;
    if(va!==vb) return va?-1:1;
    return new Date(b.last_activity_at||0)-new Date(a.last_activity_at||0);
  });
}
function numeroTag(row){
  return '<span class="ce-numero" title="Número de ingreso">#'+(row.numero_ingreso??'—')+'</span>';
}
function tipoTag(row){
  return row.tipo
    ? '<span class="ce-tipo-tag '+esc(row.tipo)+'" title="'+(row.tipo_marcado_por?'Marcado por '+esc(row.tipo_marcado_por):'Tipo de contacto')+'">'+esc(tipoLabel(row.tipo))+'</span>'
    : '<span class="ce-tipo-tag pendiente">Sin tipo</span>';
}
function filteredRows(state){
  let rows=withExtras(state,(state.conversationControl||[]).filter(r=>r.business_id===state.business?.id).map(intakeDisplayRow));
  const q=String(state.conversationQuery||'').trim().toLowerCase();
  const channel=state.conversationChannel||'all';
  const attention=state.conversationFilter||'all';
  if(channel!=='all') rows=rows.filter(r=>String(r.platform||'').toLowerCase()===channel);
  if(attention!=='all') rows=rows.filter(r=>r.attention_state===attention);
  if(q){
    rows=rows.filter(r=>{
      const hay=[
        r.participant_name,r.participant_username,r.last_message,r.request_summary,r.intent_label,
        r.context_md,r.summary_md,r.source_digest_md,r.specialist_name,r.next_apparatus_key,
        ...(Array.isArray(r.products)?r.products:[])
      ].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }
  return orderByIngreso(rows);
}
function topStats(rows){
  const count=k=>rows.filter(r=>r.attention_state===k).length;
  return {
    total:rows.length,
    reply:count('por_responder'),
    understanding:count('entendiendo'),
    ready:count('listo_para_resolver'),
    human:count('requiere_humano')
  };
}
function conversationCard(row,selected){
  const products=Array.isArray(row.products)?row.products:[];
  const unread=Number(row.unread_count||0);
  return '<button type="button" aria-current="'+(selected?'true':'false')+'" class="ce-conversation-card '+(selected?'active':'')+'" data-conversation="'+esc(row.external_conversation_id)+'" data-conversation-account="'+esc(row.account_id)+'">'+
    '<span class="ce-avatar">'+(row.participant_picture?'<img src="'+esc(row.participant_picture)+'" alt="">':esc((row.participant_name||row.participant_username||'?').slice(0,1).toUpperCase()))+'</span>'+
    '<span class="ce-card-copy">'+
      '<span class="ce-card-line">'+numeroTag(row)+'<strong>'+esc(row.participant_name||row.participant_username||'Contacto')+'</strong><small>'+esc(dateLabel(row.last_activity_at))+'</small></span>'+
      '<span class="ce-card-meta"><b>'+esc(platformMark(row.platform))+'</b> '+esc(row.platform||'RRSS')+(unread?'<em>'+unread+'</em>':'')+tipoTag(row)+'</span>'+
      '<p>'+esc(row.request_summary||row.last_message||'Conversación')+'</p>'+
      '<span class="ce-card-tags">'+chips(products.slice(0,3),'product')+'</span>'+
    '</span>'+
    '<span class="ce-attention '+esc(row.attention_state||'seguimiento')+'">'+esc(attentionLabels[row.attention_state]||'Seguimiento')+'</span>'+
  '</button>';
}

/* Lista corta de lo que entró sin tipo. Se marca una vez y sale de la lista. */
export function comunEscuchaPorClasificar({state}){
  if(String(state.conversationQuery||'').trim()) return {count:0,html:''};
  const rows=orderByIngreso(withExtras(state,(state.conversationControl||[]).filter(r=>r.business_id===state.business?.id).map(intakeDisplayRow)).filter(r=>!r.tipo));
  const total=rows.length;
  if(!total) return {count:0,html:'<div class="ce-clasificar-empty">Todo clasificado: no queda nada por clasificar.</div>'};
  const shown=rows.slice(0,8);
  return {
    count:total,
    html:'<section class="ce-clasificar" aria-label="Por clasificar">'+
      '<header class="ce-clasificar-head"><strong>Por clasificar</strong><span>'+total+' sin tipo · en orden de ingreso</span></header>'+
      shown.map(r=>'<article class="ce-clasificar-item">'+
        '<button type="button" class="ce-clasificar-open" data-conversation="'+esc(r.external_conversation_id)+'" data-conversation-account="'+esc(r.account_id)+'">'+numeroTag(r)+
          '<span class="ce-clasificar-copy"><strong>'+esc(r.participant_name||r.participant_username||'Contacto')+'</strong><small>'+esc(String(r.last_message||'Conversación').slice(0,90))+'</small></span>'+
        '</button>'+
        '<div class="ce-tipo-btns">'+TIPOS.map(([v,l])=>'<button type="button" class="ce-tipo-btn '+v+'" data-ce-tipo-set="'+v+'" data-ce-tipo-conv="'+esc(r.conversation_id)+'">'+l+'</button>').join('')+'</div>'+
      '</article>').join('')+
      (total>shown.length?'<p class="ce-clasificar-more">+'+(total-shown.length)+' más sin tipo en la lista de abajo.</p>':'')+
    '</section>'
  };
}

/* Filter only the inbox list, without rebuilding the entire application on every keystroke. */
export function comunEscuchaListResults({state}){
  const rows=filteredRows(state);
  const clasificar=comunEscuchaPorClasificar({state});
  const selectedId=String(state.selectedConversationId||'');
  return {
    count:rows.length,
    html:clasificar.html+(rows.length
      ? rows.map(r=>conversationCard(r,String(r.external_conversation_id)===selectedId)).join('')
      : '<div class="ce-list-empty">No hay conversaciones con estos filtros.</div>')
  };
}

function emptyPanel(){
  return '<section class="ce-thread-empty"><div class="ce-orbit"><span></span><b>CE</b></div><strong>Selecciona una conversación</strong><p>ComunEscucha ya ordenó la bandeja. Abre un contacto para ver el hilo, la interpretación y el especialista asignado.</p></section>';
}
function threadMarkup(state,row){
  if(!row) return emptyPanel();
  const id=String(row.external_conversation_id);
  const messages=normalizeMessages(state.conversationMessages?.[id]);
  const loading=state.conversationLoading?.[id];
  const error=state.conversationMessages?.[id]?.error;
  const sending=Boolean(state.conversationSending?.[id]);
  const sendFeedback=state.conversationSendFeedback?.[id];
  const translating=state.translationLoading?.[id];
  const translateOn=Boolean(state.translateDimension);
  const language=state.translateLanguage||'original';
  const translated=state.conversationTranslations?.[id]||{};
  const languageLabel={original:'Original',es:'Español',pt:'Português',en:'English'}[language]||language;
  const status=statusFromWorkspace(state,row);
  const quick=[
    ['Qué está pidiendo','Resume la solicitud actual y dime qué falta para resolverla.'],
    ['Preparar respuesta','Prepara una respuesta con el criterio del especialista del negocio.'],
    ['Pedir dato faltante','Identifica el dato mínimo que falta y redacta una sola pregunta.'],
    ['Resolver','Indica qué aparato debe resolver esta solicitud y qué necesita para hacerlo.']
  ];
  return '<section class="ce-thread" data-ce-thread-id="'+esc(id)+'">'+
    '<header class="ce-thread-head">'+
     '<div class="ce-mobile-navigation"><button type="button" data-ce-back-list>← Conversaciones</button><button type="button" data-ce-open-intelligence>LINK ID · MAR ↗</button></div>'+
      '<div class="ce-thread-person"><span class="ce-avatar large">'+(row.participant_picture?'<img src="'+esc(row.participant_picture)+'" alt="">':esc((row.participant_name||row.participant_username||'?').slice(0,1).toUpperCase()))+'</span><div><strong>'+esc(row.participant_name||row.participant_username||'Contacto')+' '+numeroTag(row)+'</strong><small>'+esc(row.platform||'RRSS')+' · '+esc(row.account_username||'cuenta')+'</small></div></div>'+
      '<div class="ce-thread-actions"><button class="ce-translate-entry '+(translateOn?'active':'')+'" data-translate-dimension="'+esc(id)+'"><span>文</span>'+(translateOn?'Salir de Translate':'Dimensión Translate')+'</button><span class="ce-listener">ComunEscucha</span><label>Tipo<select data-ce-tipo-select="'+esc(row.conversation_id)+'"><option value="">Sin tipo</option>'+TIPOS.map(([v,l])=>'<option value="'+v+'" '+(row.tipo===v?'selected':'')+'>'+l+'</option>').join('')+'</select></label><label>Estado<select data-conversation-status="'+esc(id)+'"><option value="pending" '+(status==='pending'?'selected':'')+'>Por responder</option><option value="open" '+(status==='open'?'selected':'')+'>En curso</option><option value="resolved" '+(status==='resolved'?'selected':'')+'>Resuelta</option></select></label>'+(Number(row.unread_count||0)>0?'<button data-mark-read="'+esc(id)+'">Marcar leído</button>':'')+'</div>'+
    '</header>'+
    (translateOn?'<div class="ce-translate-dimension"><div><span class="eyebrow">LINK · TRANSLATE</span><strong>Dimensión de traducción</strong><small>La evidencia original se conserva. Cambia de idioma sin salir del hilo.</small></div><div class="ce-language-tabs">'+['original','es','pt','en'].map(lang=>'<button data-translate-lang="'+lang+'" class="'+(language===lang?'active':'')+'">'+({original:'Original',es:'ES',pt:'PT',en:'EN'}[lang])+'</button>').join('')+'</div><span class="ce-translate-state">'+(translating?'Traduciendo…':languageLabel)+'</span></div>':'')+
    '<div class="ce-message-thread '+(translateOn?'translate-mode':'')+'">'+
      (loading?'<div class="ce-loading" role="status">Recuperando hilo…</div>':error?'<div class="ce-loading ce-thread-error" role="alert"><strong>No se pudo recuperar el historial</strong><span>'+esc(error)+'</span><button type="button" data-ce-retry-messages="'+esc(id)+'">Reintentar carga</button></div>':messages.length
        ? messages.map((m,index)=>{const text=translateOn&&language!=='original'?(translated?.[language]?.[index]||m.text):m.text;return '<div class="ce-message '+(m.outgoing?'outgoing':'incoming')+'"><p>'+esc(text)+'</p>'+(translateOn&&language!=='original'?'<span class="ce-original-peek">Original · '+esc(m.text)+'</span>':'')+'<small>'+esc(dateLabel(m.date))+'</small></div>';}).join('')
        : '<div class="ce-loading"><strong>Hilo guardado</strong><span>'+esc(row.last_message||'Sin vista previa')+'</span><small>LINK abrirá el historial completo al seleccionar esta conversación.</small></div>')+
    '</div>'+
    '<details class="ce-workbench" '+(state.ceWorkbenchOpen?'open':'')+'><summary><span>✳</span><strong>Preparar con LINK</strong><small>Asistencia privada · no se envía al cliente</small><span class="ce-disclosure">⌄</span></summary><div class="ce-workbench-body">'+
      '<div class="ce-workbench-head"><div><span class="eyebrow">MESA DE TRABAJO</span><strong>Trabaja esta conversación con LINK</strong></div><span class="ce-specialist-mini">'+esc(row.specialist_name||'Especialista pendiente')+'</span></div>'+
      '<div class="ce-quick-actions">'+quick.map(([label,prompt])=>'<button data-ce-prompt="'+esc(prompt)+'">'+esc(label)+'</button>').join('')+'</div>'+
      '<textarea id="ce-work-input" rows="2" placeholder="Escribe qué quieres resolver con esta conversación…">'+esc(state.conversationWorkDrafts?.[[state.business?.id,row.account_id,id].join(':')]||'')+'</textarea>'+
      '<div class="ce-workbench-note"><span>Esta caja prepara el trabajo del especialista; no envía nada al cliente todavía.</span><button id="ce-copy-work">Copiar instrucción</button></div>'+
    '</div></details>'+
    '<form class="ce-reply" data-reply-form="'+esc(id)+'">'+
      '<label>Respuesta al cliente<textarea id="conversation-reply" rows="3" placeholder="Revisa o escribe la respuesta final…">'+esc(state.conversationDrafts?.[[state.business?.id,row.account_id,id].join(':')]||'')+'</textarea></label>'+
      '<div><small>Salida: '+esc(row.platform||'RRSS')+' mediante Zernio · requiere aprobación humana</small><button class="primary" type="submit" '+(sending?'disabled aria-busy="true"':'')+'>'+(sending?'Enviando…':'Enviar respuesta')+'</button></div>'+ 
      (sendFeedback?'<p class="ce-send-feedback '+(sendFeedback.ok?'success':'error')+'" role="status">'+esc(sendFeedback.text)+'</p>':'')+
    '</form>'+
  '</section>';
}
function intelligenceMarkup(state,row){
  if(!row) return '<aside class="ce-intelligence empty"><span class="eyebrow">INTELIGENCIA</span><p>Selecciona una conversación.</p></aside>';
  const profile=row.response_profile||{};
  const products=Array.isArray(row.products)?row.products:[];
  const missing=Array.isArray(row.missing_data)?row.missing_data:[];
  const questions=Array.isArray(row.unresolved_questions)?row.unresolved_questions:[];
  const objections=Array.isArray(row.objections)?row.objections:[];
  const extracted=row.extracted_data&&typeof row.extracted_data==='object'?Object.entries(row.extracted_data).slice(0,10):[];
  const apparatus=row.suggested_apparatus_name||row.next_apparatus_key||'Por decidir';
  const mode=row.suggested_apparatus_mode||'draft';
  const who=row.person_name||row.participant_name||row.participant_username||'Contacto';
  const wants=row.request_summary||row.intent_label||intentLabels[row.intent_key]||'Por interpretar';
  const lastChange=row.last_message||'Sin cambio textual reciente registrado.';
  const confidence=row.confidence!==null&&row.confidence!==undefined?Math.round(Number(row.confidence)*100):null;
  const changedMeta=[
    row.source_message_count?row.source_message_count+' mensajes en contexto':null,
    row.last_activity_at?dateLabel(row.last_activity_at):null,
    row.needs_refresh?'requiere nueva lectura':null
  ].filter(Boolean).join(' · ');

  const abstraction=[
    {
      key:'QUIÉN',
      value:who,
      body:(row.platform||'RRSS')+' · '+(row.business_name||'Negocio')+(row.language?' · '+row.language:''),
      tone:'identity'
    },
    {
      key:'QUÉ QUIERE',
      value:row.intent_label||intentLabels[row.intent_key]||'Solicitud detectada',
      body:wants,
      chips:products,
      tone:'intent'
    },
    {
      key:'QUÉ SABEMOS',
      value:extracted.length?extracted.length+' datos estructurados':'Aún sin datos estructurados',
      evidence:extracted,
      tone:'known'
    },
    {
      key:'QUÉ CAMBIÓ',
      value:lastChange,
      body:changedMeta||'Último mensaje incorporado al estado de la conversación.',
      tone:'changed'
    },
    {
      key:'QUÉ ESTÁ EN DUDA',
      value:row.intake_display_pending?'Dudas aún no evaluadas':(objections.length+questions.length)?(objections.length+questions.length)+' punto(s) abierto(s)':'Sin dudas detectadas',
      chips:[...objections,...questions],
      tone:'doubt'
    },
    {
      key:'QUÉ FALTA',
      value:row.intake_display_pending?'Datos requeridos aún no evaluados':missing.length?missing.length+' dato(s) para avanzar':'Nada crítico detectado',
      chips:missing,
      tone:'missing'
    },
    {
      key:'QUÉ SIGUE',
      value:row.next_action||'Elegir el siguiente paso',
      body:'Destino sugerido: '+apparatus+' · '+(row.suggested_apparatus_kind||'resolución')+' · '+mode,
      tone:'next'
    }
  ];

  return '<aside class="ce-intelligence '+(row.intake_display_pending?'ce-intake-pending':'')+'">'+
    '<button type="button" class="ce-intelligence-close" data-ce-close-intelligence>← Volver al chat</button>'+
    '<div class="ce-side-title"><div><span class="eyebrow">COMUNESCUCHA</span><h2>Abstracción operativa</h2><p>Del hilo humano al estado accionable.</p></div><span class="ce-analysis-state '+esc(row.analysis_state||'queued')+'">'+esc(row.intake_display_pending?'Por revisar':row.analysis_state==='ready'?'Listo':row.analysis_state==='manual_review'?'Revisar':'Procesando')+'</span></div>'+
    (row.intake_display_pending?'<p class="ce-intake-warning" role="status">Interpretación pendiente o desactualizada. No usar etapas ni sugerencias anteriores para operar. La integridad del historial todavía debe verificarse.</p>':'')+
    '<details class="ce-analysis-details" '+(state.ceAnalysisOpen?'open':'')+'><summary>Interpretación completa <span>7 pasos</span></summary><section class="ce-abstraction-protocol">'+
      abstraction.map((item,index)=>'<article class="ce-abstraction-step '+esc(item.tone)+'">'+
        '<div class="ce-step-index">'+(index+1)+'</div>'+
        '<div class="ce-step-copy"><span class="ce-info-label">'+esc(item.key)+'</span><strong>'+esc(item.value)+'</strong>'+
          (item.body?'<p>'+esc(item.body)+'</p>':'')+
          (item.evidence?.length?'<div class="ce-chip-row evidence">'+item.evidence.map(([k,v])=>'<span class="ce-chip evidence">'+esc(k)+': '+esc(textOf(v))+'</span>').join('')+'</div>':'')+
          (item.chips?.length?'<div class="ce-chip-row">'+chips(item.chips,item.tone==='missing'||item.tone==='doubt'?'missing':item.tone==='intent'?'product':'')+'</div>':'')+
        '</div>'+
      '</article>').join('')+
    '</section></details>'+
    '<section class="ce-info-grid">'+
      '<div><span class="ce-info-label">ESTADO</span><strong>'+esc(attentionLabels[row.attention_state]||'Seguimiento')+'</strong></div>'+
      '<div><span class="ce-info-label">PRIORIDAD</span><strong>'+(row.priority===null?'Sin evaluar':esc(String(row.priority??50))+'/100')+'</strong></div>'+
      '<div><span class="ce-info-label">ETAPA</span><strong>'+esc(row.commercial_stage||'unknown')+'</strong></div>'+
      '<div><span class="ce-info-label">CONFIANZA</span><strong>'+(confidence===null?'—':esc(String(confidence))+'%')+'</strong></div>'+
    '</section>'+
    intakeReviewMarkup(state,row)+
    '<section class="ce-info-card specialist">'+
      '<span class="ce-info-label">ESPECIALISTA DEL NEGOCIO</span>'+
      '<strong class="ce-big">'+esc(row.specialist_name||'Sin asignar')+'</strong>'+
      '<p>'+esc(profile.goal||'Resolver la solicitud usando el criterio y conocimiento verificado del negocio.')+'</p>'+
      '<div class="ce-specialist-meta"><span>Tono</span><b>'+esc(profile.tone||'definido por negocio')+'</b><span>Autonomía</span><b>'+esc(row.autonomy_policy?.outbound_message==='human_approval_required'?'Aprobación humana':'Configurable')+'</b></div>'+
    '</section>'+
    '<section class="ce-info-card apparatus">'+
      '<span class="ce-info-label">HANDOFF</span>'+
      '<div class="ce-apparatus-row"><span>↗</span><div><strong>'+esc(apparatus)+'</strong><small>'+esc(row.suggested_apparatus_kind||'resolución')+' · '+esc(mode)+'</small></div></div>'+
      '<p>'+esc(row.next_action||'Interpretar la solicitud y elegir el siguiente paso.')+'</p>'+
    '</section>'+
  '</aside>';
}

function deepSearchMarkup(state){
  const q=String(state.conversationDeepSearchQuery||'');
  const rows=state.conversationDeepSearchResults||[];
  const loading=Boolean(state.conversationDeepSearchLoading);
  const error=state.conversationDeepSearchError||'';
  return '<section class="ce-deep-search-panel">'+
    '<form id="ce-deep-search-form" class="ce-deep-search-form">'+
      '<div><span class="eyebrow">BUSCADOR TRANSVERSAL</span><strong>Buscar dentro de todas las conversaciones</strong><small>Busca palabras dentro de los mensajes guardados de este negocio.</small></div>'+
      '<label><span>⌕</span><input id="ce-deep-search" value="'+esc(q)+'" placeholder="Ej: Yasmeen, Piedras Rojas, alergia, pago, pickup…"></label>'+
      '<button type="submit">'+(loading?'Buscando…':'Buscar')+'</button>'+
      (q?'<button type="button" id="ce-deep-search-clear" class="ghost">Limpiar</button>':'')+
    '</form>'+
    (error?'<div class="ce-deep-search-error">'+esc(error)+'</div>':'')+
    (q&&!loading?'<div class="ce-deep-search-meta"><strong>'+rows.length+' coincidencia'+(rows.length===1?'':'s')+'</strong><span>en mensajes guardados</span></div>':'')+
    (rows.length?'<div class="ce-deep-search-results">'+rows.map(r=>'<button class="ce-deep-result" data-ce-search-result="'+esc(r.external_conversation_id)+'" data-account-id="'+esc(r.account_id||'')+'">'+
      '<span class="ce-platform-dot">'+esc(platformMark(r.platform))+'</span><div><strong>'+esc(r.participant_name||'Contacto')+'</strong><p>'+esc(r.message||'')+'</p><small>'+esc(dateLabel(r.platform_created_at||r.created_at))+' · '+esc(r.direction||'mensaje')+'</small></div><b>→</b></button>').join('')+'</div>':'')+
  '</section>';
}

export function comunEscuchaSection({state}){
  if(!state.canManage){
    return '<section class="section-heading compact"><div><span class="eyebrow">COMUNESCUCHA</span><h1>Conversaciones</h1><p>La memoria social es privada. Entra en modo Administración para leer, clasificar y responder.</p></div></section>';
  }
  const all=(state.conversationControl||[]).filter(r=>r.business_id===state.business?.id).map(intakeDisplayRow);
  const listResults=comunEscuchaListResults({state});
  const stats=topStats(all);
  const selected=all.find(r=>String(r.external_conversation_id)===String(state.selectedConversationId))||null;
  const channels=[...new Set(all.map(r=>String(r.platform||'').toLowerCase()).filter(Boolean))].sort();
  const lastSync=state.lastInboxRefreshAt||state.workspace?.last_full_sync_at||null;
  const refreshLabel=state.inboxRefreshing?'Actualizando…':'Actualizar ahora';
  const tabs=[
    ['all','Todas',stats.total],
    ['por_responder','Por responder',stats.reply],
    ['entendiendo','Entendiendo',stats.understanding],
    ['listo_para_resolver','Listas',stats.ready],
    ['requiere_humano','Humano',stats.human],
    ['esperando_cliente','Esperando',all.filter(r=>r.attention_state==='esperando_cliente').length]
  ];

  return '<section class="comunescucha-page">'+
    '<header class="ce-hero"><div class="ce-page-title"><span class="eyebrow">LINK WORLD / MAR / COMUNESCUCHA</span><h1>Conversaciones</h1><p>'+esc(state.business?.name||'Negocio')+' · Atención e inteligencia en un mismo lugar</p></div>'+
      '<div class="ce-page-actions"><div class="ce-live-sync"><button type="button" id="ce-refresh" class="'+(state.inboxRefreshing?'refreshing':'')+'" '+(state.inboxRefreshing?'disabled':'')+'>↻ '+esc(refreshLabel)+'</button><small>'+(lastSync?'Actualizado '+esc(dateLabel(lastSync)):'Sin actualización reciente')+'</small></div>'+
        '<div class="ce-panel-togglebar" role="group" aria-label="Distribución de ComunEscucha"><button type="button" data-ce-fold="list" aria-controls="ce-conversation-list" aria-pressed="false">☷ <span>Conversaciones</span></button><button type="button" data-ce-fold="intelligence" aria-controls="ce-intelligence-panel" aria-pressed="false">◈ <span>Inteligencia</span></button><button type="button" data-ce-fold="focus" aria-pressed="false">⛶ <span>Vista libre</span></button></div>'+
      '</div></header>'+
    '<details class="ce-deep-search-drawer" '+(state.ceDeepSearchOpen||state.conversationDeepSearchQuery?'open':'')+'><summary>⌕ Buscar dentro del historial de mensajes</summary>'+deepSearchMarkup(state)+'</details>'+
    '<div class="comunescucha-shell '+(selected?'ce-mobile-thread ':'')+(state.ceMobileIntelligenceOpen?'ce-mobile-intelligence':'')+'">'+
      '<aside class="ce-list" id="ce-conversation-list" aria-label="Bandeja de conversaciones">'+
        '<div class="ce-list-head"><div><strong>Bandeja de entrada</strong><small><span data-ce-list-count>'+listResults.count+'</span> conversaciones · '+stats.reply+' por responder</small></div><span class="ce-live-indicator" title="Datos guardados">●</span></div>'+
        '<div class="ce-toolbar"><label class="ce-search"><span aria-hidden="true">⌕</span><input id="ce-search" type="search" value="'+esc(state.conversationQuery||'')+'" placeholder="Buscar contacto o mensaje" aria-label="Buscar conversaciones"></label><select id="ce-channel" aria-label="Filtrar por canal"><option value="all">Todos los canales</option>'+channels.map(c=>'<option value="'+esc(c)+'" '+(state.conversationChannel===c?'selected':'')+'>'+esc(c[0].toUpperCase()+c.slice(1))+'</option>').join('')+'</select></div>'+
        '<div class="ce-tabbar" role="group" aria-label="Filtrar por estado">'+tabs.map(([key,label,count])=>'<button type="button" data-ce-state="'+esc(key)+'" aria-pressed="'+((state.conversationFilter||'all')===key?'true':'false')+'" class="'+((state.conversationFilter||'all')===key?'active':'')+'"><span>'+esc(label)+'</span><b>'+count+'</b></button>').join('')+'</div>'+
        '<div class="ce-list-scroll">'+listResults.html+'</div>'+
      '</aside>'+
      '<div class="ce-resizer left" data-ce-resizer="left" role="separator" aria-label="Ajustar ancho de lista" title="Arrastra para cambiar el ancho · doble clic para restablecer"></div>'+
      threadMarkup(state,selected)+
      '<div class="ce-resizer right" data-ce-resizer="right" role="separator" aria-label="Ajustar ancho de inteligencia" title="Arrastra para cambiar el ancho · doble clic para restablecer"></div>'+
      intelligenceMarkup(state,selected).replace('class="ce-intelligence','id="ce-intelligence-panel" class="ce-intelligence')+
    '</div>'+
  '</section>';
                                                                                                                                                                                                                                                                             }
