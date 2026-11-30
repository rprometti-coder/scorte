/* Scorte - web app offline-first.
   Dati locali in IndexedDB; ogni modifica diventa un'operazione (op) in coda che viene inviata
   al backend Google Apps Script quando c'è rete. Il server applica le op una sola volta (id univoco). */
(() => {
"use strict";

const VERSION = "1.1.0";
const ZXING_URL = "https://unpkg.com/@zxing/library@0.21.3/umd/index.min.js";
const DEFAULT_CATS = ["Frutta e verdura","Pasta, riso e cereali","Legumi","Carne e pesce","Latticini e uova","Colazione","Conserve e scatolame","Condimenti e spezie","Snack e dolci","Bevande","Surgelati","Igiene personale","Casa e pulizia","Altro"];
const URG_LABEL = { urgente:"Urgente", compra:"Da comprare", sconto:"Se in offerta" };
const URG_ORDER = { urgente:0, compra:1, sconto:2 };
const SVG = {
  check:'<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  minus:'<svg viewBox="0 0 24 24"><path d="M5 12h14"/></svg>',
  plus:'<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  chev:'<svg class="chev" viewBox="0 0 8 13"><path d="M1.5 1.5l5 5-5 5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  back:'<svg class="i" viewBox="0 0 12 20"><path d="M10 2L2 10l8 8"/></svg>',
  close:'<svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  search:'<svg class="i" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>'
};

/* ---------------- stato ---------------- */
const S = {
  prodotti:new Map(), lista:new Map(), prezzi:[], categorie:DEFAULT_CATS.slice(),
  outbox:[], cfg:{ url:"", token:"", user:"" }, lastSync:null, syncing:false, syncErr:null,
  view:"lista", listFilter:"tutte", search:"",
  mode:"in", qty:1, stream:null, scanLoop:null, pending:null, lastScan:null
};

/* ---------------- utilità ---------------- */
const $ = (s, r=document) => r.querySelector(s);
const $$ = (s, r=document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const norm = s => String(s||"").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/[^a-z0-9 ]/g," ").replace(/\s+/g," ").trim();
const num = v => { const n = Number(String(v ?? "").replace(",", ".")); return isFinite(n) ? n : 0; };
const eur = n => (n==null||n===""||isNaN(n)) ? "–" : Number(n).toLocaleString("it-IT",{style:"currency",currency:"EUR"});
const fmtQ = n => Number(n||0).toLocaleString("it-IT",{maximumFractionDigits:2});
const today = () => new Date().toLocaleDateString("sv-SE");
const nowStr = () => new Date().toLocaleString("sv-SE").slice(0,19);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36)+Math.random().toString(36).slice(2));
const newProdId = () => "p" + Date.now().toString(36) + Math.random().toString(36).slice(2,6);
const isTrue = v => v === true || String(v).toUpperCase() === "TRUE";
const codes = p => String(p.barcode||"").split(/[,;\s]+/).filter(Boolean);
const prodList = () => [...S.prodotti.values()].sort((a,b)=>String(a.nome).localeCompare(String(b.nome),"it"));
const catOf = x => x.categoria || "Altro";
const catRank = c => { const i = S.categorie.indexOf(c); return i < 0 ? 99 : i; };
const byCat = (a,b) => catRank(a)-catRank(b) || a.localeCompare(b,"it");
const fmtSize = p => num(p.formato) ? `${fmtQ(p.formato)} ${p.unitaFormato||""}`.trim() : "";

/* ---------------- IndexedDB (chiave/valore) ---------------- */
let dbP;
function idb(){
  if(dbP) return dbP;
  dbP = new Promise((res,rej)=>{
    const r = indexedDB.open("scorte",1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return dbP;
}
async function kvGet(k){ try{ const db=await idb(); return await new Promise((res,rej)=>{ const q=db.transaction("kv").objectStore("kv").get(k); q.onsuccess=()=>res(q.result); q.onerror=()=>rej(q.error); }); }catch(_){ try{ return JSON.parse(localStorage.getItem("scorte."+k)); }catch(__){ return undefined; } } }
async function kvSet(k,v){ try{ const db=await idb(); await new Promise((res,rej)=>{ const t=db.transaction("kv","readwrite"); t.objectStore("kv").put(v,k); t.oncomplete=res; t.onerror=()=>rej(t.error); }); }catch(_){ try{ localStorage.setItem("scorte."+k, JSON.stringify(v)); }catch(__){} } }
let saveT;
function persist(){
  clearTimeout(saveT);
  saveT = setTimeout(()=>{
    kvSet("state", { prodotti:[...S.prodotti.values()], lista:[...S.lista.values()], prezzi:S.prezzi, categorie:S.categorie, lastSync:S.lastSync });
    kvSet("outbox", S.outbox);
  }, 150);
}

/* ---------------- logica di dominio ---------------- */
function urgency(p){
  const m = String(p.urgenzaManuale||"").toLowerCase();
  if(m === "nessuna") return null;
  if(URG_LABEL[m]) return m;
  // soglia = scorta minima: il prodotto va in lista quando ne hai MENO di così
  const q = num(p.quantita), s = num(p.soglia);
  if(s <= 0 || q >= s) return null;
  if(isTrue(p.lungaConservazione)) return q <= 0 ? "compra" : "sconto";
  return q <= 0 ? "urgente" : "compra";
}
function unitPrice(prezzo, conf, formato, unita){
  prezzo = num(prezzo); conf = num(conf) || 1; formato = num(formato);
  if(!prezzo) return { value:null, unit:"" };
  if(unita === "g" && formato) return { value:prezzo/(conf*formato)*1000, unit:"kg" };
  if(unita === "ml" && formato) return { value:prezzo/(conf*formato)*1000, unit:"l" };
  return { value:prezzo/(conf*(unita==="pz" && formato ? formato : 1)), unit:"pz" };
}
function pricesOf(id){ return S.prezzi.filter(x=>String(x.prodottoId)===String(id) && num(x.prezzoUnitario)>0); }
function priceStats(id){
  const pr = pricesOf(id); if(!pr.length) return null;
  const v = pr.map(x=>num(x.prezzoUnitario));
  return { n:pr.length, last:pr[pr.length-1], unit:pr[pr.length-1].unitaPrezzo, min:Math.min(...v), max:Math.max(...v), avg:v.reduce((a,b)=>a+b,0)/v.length };
}
function verdict(id, unitVal){
  const st = priceStats(id); if(!st || unitVal==null) return "";
  const d = (unitVal - st.avg)/st.avg, u = "/"+st.unit;
  if(unitVal <= st.min) return `<span class="verdict lo">Il prezzo più basso finora · media ${eur(st.avg)}${u}</span>`;
  if(d > 0.05) return `<span class="verdict hi">${Math.round(d*100)}% sopra la tua media di ${eur(st.avg)}${u}</span>`;
  if(d < -0.05) return `<span class="verdict lo">${Math.round(-d*100)}% sotto la tua media di ${eur(st.avg)}${u}</span>`;
  return `<span class="verdict">In linea con la tua media di ${eur(st.avg)}${u}</span>`;
}
function daysTo(dateStr){
  if(!dateStr) return null;
  const d = new Date(String(dateStr).slice(0,10)+"T00:00:00"); if(isNaN(d)) return null;
  return Math.round((d - new Date(today()+"T00:00:00"))/864e5);
}
function scadText(p){
  const dd = daysTo(p.scadenza); if(dd==null || dd>7) return "";
  return dd<0 ? "scaduto" : dd===0 ? "scade oggi" : dd===1 ? "scade domani" : `scade tra ${dd} giorni`;
}

/* Lista della spesa = prodotti sotto la scorta minima (automatici) + righe manuali o scritte dalle chat. */
function shoppingItems(){
  const out = new Map();
  for(const p of S.prodotti.values()){
    const u = urgency(p); if(!u) continue;
    const row = S.lista.get("auto:"+p.id);
    out.set("auto:"+p.id, { id:"auto:"+p.id, prodottoId:p.id, nome:p.nome, categoria:catOf(p), urgenza:u, quantita:"", fonte:"auto",
      spuntato: row ? isTrue(row.spuntato) : false, note: lowNote(p) });
  }
  for(const r of S.lista.values()){
    if(String(r.id).startsWith("auto:")) continue;
    const u = URG_LABEL[String(r.urgenza).toLowerCase()] ? String(r.urgenza).toLowerCase() : "compra";
    const p = r.prodottoId ? S.prodotti.get(String(r.prodottoId)) : null;
    const it = { id:r.id, prodottoId:p ? p.id : "", nome:r.nome || (p&&p.nome) || "?", categoria:r.categoria || (p?catOf(p):"Altro"),
      urgenza:u, quantita:r.quantita, fonte:r.fonte||"manuale", spuntato:isTrue(r.spuntato), note:r.note||"" };
    const a = p && out.get("auto:"+p.id);
    if(a){ // stesso prodotto già in lista automatica: unisco, vince l'urgenza più alta
      if(URG_ORDER[it.urgenza] < URG_ORDER[a.urgenza]) a.urgenza = it.urgenza;
      a.note = [it.note, a.note].filter(Boolean).join(" · "); a.extra = it.id; a.fonte = it.fonte;
      if(it.quantita) a.quantita = it.quantita;
      a.spuntato = a.spuntato || it.spuntato;
    } else out.set(it.id, it);
  }
  return [...out.values()];
}
function lowNote(p){
  const q = num(p.quantita);
  return q<=0 ? "Finito" : `Ne resta ${fmtQ(q)}`;
}

/* ---------------- operazioni (coda offline) ---------------- */
function queue(type, payload){
  const op = { id:uid(), type, payload, ts:Date.now() };
  applyLocal(op);
  S.outbox.push(op);
  // se il prodotto non è più da comprare, tolgo l'eventuale spunta rimasta in lista
  if(type === "product.move" || type === "product.upsert" || type === "product.delete"){
    const key = "auto:" + payload.id, p = S.prodotti.get(payload.id);
    if(S.lista.has(key) && (!p || !urgency(p))){ const d = { id:uid(), type:"list.delete", payload:{ id:key }, ts:Date.now() }; applyLocal(d); S.outbox.push(d); }
  }
  persist(); refresh(); scheduleSync(1200);
  return op;
}
function applyLocal(op){
  const p = op.payload || {};
  switch(op.type){
    case "product.upsert": {
      const cur = S.prodotti.get(p.id);
      if(cur){ const f={...p.fields}; delete f.quantita; Object.assign(cur, f); cur.aggiornato = nowStr(); }
      else S.prodotti.set(p.id, { id:p.id, ...p.fields, quantita:num(p.fields.quantita) });
      break;
    }
    case "product.move": {
      const cur = S.prodotti.get(p.id); if(cur) cur.quantita = Math.max(0, Math.round((num(cur.quantita)+num(p.delta))*1000)/1000);
      break;
    }
    case "product.delete": S.prodotti.delete(p.id); break;
    case "list.upsert": { const cur = S.lista.get(p.id); S.lista.set(p.id, { ...(cur||{ id:p.id, data:today() }), ...p.fields, id:p.id }); break; }
    case "list.delete": S.lista.delete(p.id); break;
    case "price.add": {
      const pr = S.prodotti.get(p.prodottoId) || {};
      const formato = p.formato ?? pr.formato, unitaF = p.unitaFormato || pr.unitaFormato || "pz";
      const up = unitPrice(p.prezzo, p.confezioni, formato, unitaF);
      S.prezzi.push({ opId:op.id, data:p.data||nowStr(), prodottoId:p.prodottoId, nome:p.nome||pr.nome, prezzo:num(p.prezzo), confezioni:num(p.confezioni)||1,
        formato, unitaFormato:unitaF, prezzoUnitario: up.value==null ? "" : Math.round(up.value*1000)/1000, unitaPrezzo:up.unit, negozio:p.negozio||"", offerta:!!p.offerta });
      break;
    }
  }
}

/* ---------------- sincronizzazione ---------------- */
let syncT;
function scheduleSync(ms){ clearTimeout(syncT); syncT = setTimeout(sync, ms); }
async function api(body){
  // nessun header Content-Type: il browser usa text/plain e non fa la richiesta preliminare CORS,
  // che Apps Script non gestisce
  const r = await fetch(S.cfg.url, { method:"POST", body:JSON.stringify({ ...body, token:S.cfg.token }), redirect:"follow" });
  const j = await r.json();
  if(!j.ok) throw Object.assign(new Error(j.msg||j.error), { code:j.error });
  return j;
}
async function sync(){
  if(!S.cfg.url || !S.cfg.token){ setStatus(); return; }
  if(S.syncing){ scheduleSync(2000); return; }
  if(!navigator.onLine){ setStatus(); return; }
  S.syncing = true; setStatus();
  const sending = S.outbox.slice();
  try{
    const j = await api({ action:"sync", ops:sending });
    const sent = new Set(sending.map(o=>o.id));
    S.outbox = S.outbox.filter(o=>!sent.has(o.id));
    loadState(j.state);
    for(const op of S.outbox) applyLocal(op); // modifiche fatte mentre la richiesta era in corso
    S.lastSync = Date.now(); S.syncErr = null; S.cfg.user = j.user || S.cfg.user;
    const errs = Object.values(j.results||{}).filter(v=>String(v).startsWith("err"));
    if(errs.length) toast(`${errs.length} modifiche rifiutate dal foglio`);
  }catch(e){
    S.syncErr = e.code === "unauthorized" ? "Token non valido" : e.code ? "Errore del foglio" : "Rete non raggiungibile";
  }finally{
    S.syncing = false; persist(); refresh(); setStatus();
    if(S.outbox.length) scheduleSync(S.syncErr ? 30000 : 1500); // con errore riprovo ogni 30 secondi
  }
}
function loadState(st){
  if(!st) return;
  S.prodotti = new Map((st.prodotti||[]).map(p=>[String(p.id), { ...p, id:String(p.id) }]));
  S.lista = new Map((st.lista||[]).map(r=>[String(r.id), { ...r, id:String(r.id) }]));
  S.prezzi = st.prezzi || [];
  if(st.categorie && st.categorie.length) S.categorie = st.categorie;
}
function statusInfo(){
  const n = S.outbox.length;
  if(!S.cfg.url) return ["wait", "Non collegato"];
  if(S.syncing) return ["wait", "Sincronizzo…"];
  if(!navigator.onLine) return ["wait", n ? `Offline · ${n} in attesa` : "Offline"];
  if(S.syncErr) return ["err", n ? `${S.syncErr} · ${n} in attesa` : S.syncErr];
  if(n) return ["wait", `${n} in attesa`];
  return ["ok", S.lastSync ? "Aggiornato alle " + new Date(S.lastSync).toLocaleTimeString("it-IT",{hour:"2-digit",minute:"2-digit"}) : "Collegato"];
}
function setStatus(){ const [k,t] = statusInfo(); $("#sync").innerHTML = `<span class="dot ${k}"></span><span>${esc(t)}</span>`; }

/* ---------------- componenti di base ---------------- */
let toastT;
function toast(msg, action){
  const t = $("#toast"); t.innerHTML = `<span>${esc(msg)}</span>`;
  if(action){ const b=document.createElement("button"); b.textContent=action.label; b.onclick=()=>{ action.fn(); t.hidden=true; }; t.append(b); }
  t.hidden=false; clearTimeout(toastT); toastT=setTimeout(()=>t.hidden=true, action?5000:2600);
}
function stepperHtml(attrs){ return `<span class="stepper"><button data-act="dec" ${attrs} aria-label="Togli uno">${SVG.minus}</button><button data-act="inc" ${attrs} aria-label="Aggiungi uno">${SVG.plus}</button></span>`; }

/* Pagina che entra da destra (dettaglio, prezzi, impostazioni) */
function openPage({ title, html, back="Indietro", action }){
  const el = document.createElement("div"); el.className = "page";
  el.innerHTML = `<div class="pnav"><button class="l" data-x>${SVG.back}<span>${esc(back)}</span></button><div class="ttl">${esc(title)}</div>${action?`<button class="rr" data-a>${esc(action.label)}</button>`:"<span></span>"}</div><div class="inner">${html}</div>`;
  $("#layer").append(el);
  requestAnimationFrame(()=>requestAnimationFrame(()=>el.classList.add("in")));
  const close = ()=>{ el.classList.remove("in"); setTimeout(()=>el.remove(), 320); };
  $("[data-x]", el).onclick = close;
  if(action) $("[data-a]", el).onclick = ()=>action.fn(close);
  el.close = close;
  return el;
}
/* Foglio modale dal basso (aggiunte rapide, conclusione spesa) */
function openSheet({ title, html, cancel="Annulla", action }){
  const scrim = document.createElement("div"); scrim.className = "scrim";
  const el = document.createElement("div"); el.className = "sheet"; el.setAttribute("role","dialog");
  el.innerHTML = `<div class="grab"></div><div class="pnav"><button class="l" data-x>${esc(cancel)}</button><div class="ttl">${esc(title)}</div>${action?`<button class="rr" data-a>${esc(action.label)}</button>`:"<span></span>"}</div>${html}`;
  $("#layer").append(scrim, el);
  requestAnimationFrame(()=>requestAnimationFrame(()=>{ scrim.classList.add("in"); el.classList.add("in"); }));
  const close = ()=>{ scrim.classList.remove("in"); el.classList.remove("in"); setTimeout(()=>{ scrim.remove(); el.remove(); }, 330); };
  scrim.onclick = close; $("[data-x]", el).onclick = close;
  if(action) $("[data-a]", el).onclick = ()=>action.fn(close);
  el.close = close;
  return el;
}

/* ---------------- schermata principale ---------------- */
const VIEWS = { lista:{ title:"Spesa", add:"Aggiungi alla lista", mount:renderLista }, dispensa:{ title:"Dispensa", add:"Nuovo prodotto", mount:renderDispensa } };
function go(v){
  S.view = v; try{ localStorage.setItem("scorte.view", v); }catch(_){}
  $("#title").textContent = VIEWS[v].title;
  $("#add-label").textContent = VIEWS[v].add;
  $$("#seg button").forEach(b=>b.setAttribute("aria-pressed", b.dataset.v===v));
  $("#view").innerHTML = "";
  VIEWS[v].mount(); window.scrollTo(0,0);
}
function refresh(){ VIEWS[S.view].mount(true); $$(".page").forEach(p=>p.refresh && p.refresh()); }

/* ---------------- LISTA DELLA SPESA ---------------- */
function renderLista(){
  const items = shoppingItems();
  const open = items.filter(i=>!i.spuntato), cart = items.filter(i=>i.spuntato);
  const n = { urgente:0, compra:0, sconto:0 }; open.forEach(i=>n[i.urgenza]++);
  const shown = open.filter(i => S.listFilter==="tutte" || i.urgenza===S.listFilter);
  const summary = [n.urgente && `${n.urgente} urgenti`, n.compra && `${n.compra} da comprare`, n.sconto && `${n.sconto} se in offerta`].filter(Boolean).join(" · ") || "Niente da comprare";
  let html = `<div class="subhead"><span>${summary}</span>
    <select class="menu" id="l-filter" aria-label="Filtra">${[["tutte","Tutto"],["urgente","Solo urgenti"],["compra","Da comprare"],["sconto","Se in offerta"]].map(([v,l])=>`<option value="${v}" ${S.listFilter===v?"selected":""}>${l}</option>`).join("")}</select></div>`;
  if(!items.length){
    html += `<div class="empty"><span class="t">La lista è vuota</span>Quando un prodotto scende sotto la scorta minima compare qui da solo. Le chat della dieta possono aggiungere quello che serve per i prossimi allenamenti.</div>`;
  } else {
    const groups = {}; shown.forEach(i=>(groups[i.categoria] ||= []).push(i));
    html += Object.keys(groups).sort(byCat).map(cat=>{
      const g = groups[cat].sort((a,b)=>(URG_ORDER[a.urgenza]-URG_ORDER[b.urgenza]) || String(a.nome).localeCompare(String(b.nome),"it"));
      return `<div class="sh"><span>${esc(cat)}</span></div><div class="section"><div class="group" style="--inset:52px">${g.map(listCell).join("")}</div></div>`;
    }).join("");
    if(!shown.length) html += `<div class="empty">Nessun prodotto con questo filtro.</div>`;
    if(cart.length){
      html += `<div class="sh"><span>Nel carrello</span><span>${cart.length}</span></div><div class="section"><div class="group" style="--inset:52px">${cart.map(listCell).join("")}</div>
        <div style="margin-top:16px"><button class="pillbtn wide" id="l-done">Concludi spesa</button></div></div>
        <p class="note">Aggiunge i prodotti spuntati alla dispensa. Se vuoi, puoi indicare anche il prezzo.</p>`;
    }
  }
  $("#view").innerHTML = html;
  $("#l-filter").onchange = e=>{ S.listFilter = e.target.value; renderLista(); };
  $$("#view [data-tick]").forEach(c=>c.onclick=()=>toggleCheck(c.dataset.tick));
  const d = $("#l-done"); if(d) d.onclick = openConclude;
}
function listCell(i){
  const sub = [i.quantita && `× ${esc(i.quantita)}`, i.fonte==="claude" && "<b>Dieta</b>", esc(i.note)].filter(Boolean).join(" · ");
  return `<button class="cell tap ${i.spuntato?"done":""}" data-tick="${esc(i.id)}" role="checkbox" aria-checked="${i.spuntato}">
    <span class="tick ${i.spuntato?"on":""}">${SVG.check}</span>
    <span class="body"><span class="t">${esc(i.nome)}</span>${sub?`<span class="s">${sub}</span>`:""}</span>
    ${i.spuntato?"":`<span class="u ${i.urgenza}">${URG_LABEL[i.urgenza]}</span>`}
  </button>`;
}
function toggleCheck(id){
  const it = shoppingItems().find(i=>i.id===id); if(!it) return;
  const on = !it.spuntato;
  if(id.startsWith("auto:")) queue("list.upsert", { id, fields:{ prodottoId:it.prodottoId, nome:it.nome, categoria:it.categoria, urgenza:it.urgenza, fonte:"auto", spuntato:on } });
  else queue("list.upsert", { id, fields:{ spuntato:on } });
  if(it.extra) queue("list.upsert", { id:it.extra, fields:{ spuntato:on } });
  navigator.vibrate?.(10);
}
function openListAdd(){
  let pid = "";
  const sh = openSheet({ title:"Nuovo elemento", action:{ label:"Aggiungi", fn:close=>{
    const nome = $("#la-n", sh).value.trim(); if(!nome) return $("#la-n", sh).focus();
    queue("list.upsert", { id:"m-"+uid(), fields:{ prodottoId:pid, nome, categoria:$("#la-c", sh).value, urgenza:$("#la-u", sh).value,
      quantita:$("#la-q", sh).value.trim(), fonte:"manuale", spuntato:false, data:today() } });
    close(); toast(`${nome} aggiunto alla lista`);
  } }, html:`
    <div class="section" style="margin-top:12px"><div class="group">
      <div class="cell"><input id="la-n" style="text-align:left;color:var(--label)" placeholder="Prodotto" autocomplete="off"></div>
    </div><div class="group" id="la-s" style="margin-top:8px" hidden></div></div>
    <div class="section" style="margin-top:20px"><div class="group">
      <label class="cell"><span class="k">Quantità</span><input id="la-q" placeholder="es. 2 o 500 g"></label>
      <label class="cell"><span class="k">Urgenza</span><select id="la-u"><option value="urgente">Urgente</option><option value="compra" selected>Da comprare</option><option value="sconto">Se in offerta</option></select></label>
      <label class="cell"><span class="k">Reparto</span><select id="la-c">${S.categorie.map(c=>`<option ${c==="Altro"?"selected":""}>${esc(c)}</option>`).join("")}</select></label>
    </div></div>` });
  const n = $("#la-n", sh); setTimeout(()=>n.focus(), 350);
  n.oninput = ()=>{
    pid = ""; const q = norm(n.value), box = $("#la-s", sh);
    const m = q ? prodList().filter(p=>norm(p.nome).includes(q)).slice(0,4) : [];
    box.hidden = !m.length;
    box.innerHTML = m.map(p=>`<button class="cell tap" data-id="${esc(p.id)}"><span class="body"><span class="t">${esc(p.nome)}</span><span class="s">${esc(catOf(p))} · ${fmtQ(p.quantita)} in casa</span></span></button>`).join("");
    $$("button", box).forEach(b=>b.onclick=()=>{ const p=S.prodotti.get(b.dataset.id); pid=p.id; n.value=p.nome; $("#la-c", sh).value=catOf(p); box.hidden=true; });
  };
}
function openConclude(){
  const done = shoppingItems().filter(i=>i.spuntato);
  const sh = openSheet({ title:"Concludi spesa", action:{ label:"Fine", fn:close=>{
    const shop = $("#c-shop", sh).value.trim();
    $$(".c-row", sh).forEach(r=>{
      const it = done.find(i=>i.id===r.dataset.id);
      const qty = num($(".c-q", r).textContent) || 1, price = num($(".c-p", r).value), off = $(".c-o", r).checked;
      let pid = it.prodottoId;
      if(pid && S.prodotti.get(pid)) queue("product.move", { id:pid, delta:qty, origine:"spesa" });
      else { pid = newProdId(); queue("product.upsert", { id:pid, origine:"spesa", fields:{ nome:it.nome, categoria:it.categoria, quantita:qty, soglia:1, unitaFormato:"pz" } }); }
      if(price) queue("price.add", { prodottoId:pid, nome:it.nome, prezzo:price, confezioni:qty, negozio:shop, offerta:off, data:nowStr() });
      if(S.lista.has(it.id)) queue("list.delete", { id:it.id });
      if(it.extra) queue("list.delete", { id:it.extra });
    });
    close(); toast(`${done.length} prodotti aggiunti alla dispensa`);
  } }, html:`
    <div class="section" style="margin-top:12px"><div class="group"><label class="cell"><span class="k">Negozio</span><input id="c-shop" placeholder="facoltativo"></label></div></div>
    ${done.map(i=>{
      const p = i.prodottoId && S.prodotti.get(i.prodottoId);
      const q = num(/^[\d.,]+$/.test(String(i.quantita)) ? i.quantita : 1) || 1;
      return `<div class="sh"><span>${esc(i.nome)}</span>${p?"":"<span>nuovo</span>"}</div>
      <div class="section c-row" data-id="${esc(i.id)}"><div class="group">
        <div class="cell"><span class="body">Confezioni</span><span class="qty c-q">${q}</span>${stepperHtml("")}</div>
        <label class="cell"><span class="k">Prezzo totale</span><input class="c-p num" inputmode="decimal" placeholder="€ facoltativo"></label>
        <label class="cell"><span class="body">In offerta</span><input type="checkbox" class="switch c-o"></label>
      </div><div class="foot c-v"></div></div>`; }).join("")}
    <p class="note">Il prezzo serve per lo storico al kg o al litro: così vedi se stai pagando più o meno del solito.</p>` });
  $$(".c-row", sh).forEach(r=>{
    const it = done.find(i=>i.id===r.dataset.id); const p = it.prodottoId && S.prodotti.get(it.prodottoId);
    const qEl = $(".c-q", r);
    const upd = ()=>{ if(!p) return; const up = unitPrice($(".c-p", r).value, qEl.textContent, p.formato, p.unitaFormato);
      $(".c-v", r).innerHTML = up.value ? `${eur(up.value)}/${up.unit} ${verdict(p.id, up.value)}` : ""; };
    $$("[data-act]", r).forEach(b=>b.onclick=()=>{ qEl.textContent = Math.max(1, num(qEl.textContent) + (b.dataset.act==="inc"?1:-1)); upd(); });
    $(".c-p", r).oninput = upd;
  });
}

/* ---------------- DISPENSA ---------------- */
function renderDispensa(isRefresh){
  if(!isRefresh || !$("#d-q")){
    $("#view").innerHTML = `<div class="searchbar">${SVG.search}<input id="d-q" type="search" placeholder="Cerca" value="${esc(S.search)}"></div><div id="disp"></div>`;
    $("#d-q").oninput = e=>{ S.search = e.target.value; renderDispensa(true); };
  }
  const all = prodList(), q = norm(S.search);
  const shown = all.filter(p=>!q || norm(p.nome+" "+(p.note||"")+" "+catOf(p)).includes(q));
  const el = $("#disp");
  if(!all.length){ el.innerHTML = `<div class="empty"><span class="t">Dispensa vuota</span>Tocca Scansiona e inquadra il codice a barre di un prodotto, oppure aggiungilo a mano.</div>`; return; }
  if(!shown.length){ el.innerHTML = `<div class="empty">Nessun prodotto trovato.</div>`; return; }
  const groups = {}; shown.forEach(p=>(groups[catOf(p)] ||= []).push(p));
  el.innerHTML = Object.keys(groups).sort(byCat).map(cat=>`
    <div class="sh"><span>${esc(cat)}</span><span>${groups[cat].length}</span></div>
    <div class="section"><div class="group">${groups[cat].map(p=>{
      const u = urgency(p), sc = scadText(p);
      const sub = [fmtSize(p), sc && `<span style="color:var(--red)">${sc}</span>`, u && `<span class="u ${u}" style="font-weight:500">${URG_LABEL[u]}</span>`].filter(Boolean).join(" · ");
      return `<div class="cell"><span class="bar-u ${u||""}"></span>
        <button class="body tap" data-open="${esc(p.id)}" style="text-align:left"><span class="t">${esc(p.nome)}</span>${sub?`<span class="s">${sub}</span>`:""}</button>
        <span class="qty ${num(p.quantita)<=0?"zero":""}">${fmtQ(p.quantita)}</span>${stepperHtml(`data-id="${esc(p.id)}"`)}
      </div>`; }).join("")}</div></div>`).join("");
  $$("[data-open]", el).forEach(b=>b.onclick=()=>openProduct(b.dataset.open));
  $$("[data-act]", el).forEach(b=>b.onclick=()=>move(b.dataset.id, b.dataset.act==="inc"?1:-1, "manuale"));
}
function move(id, delta, origine){
  const p = S.prodotti.get(id); if(!p) return;
  if(delta < 0 && num(p.quantita) <= 0){ toast(`${p.nome} è già a zero`); return; }
  queue("product.move", { id, delta, origine });
  navigator.vibrate?.(8);
  toast(`${p.nome}: ${fmtQ(S.prodotti.get(id).quantita)} in casa`, { label:"Annulla", fn:()=>queue("product.move", { id, delta:-delta, origine:"annulla" }) });
}

/* Scheda prodotto (nuovo o esistente) */
function openProduct(id, preset={}){
  const isNew = !id;
  const p = id ? { ...S.prodotti.get(id) } : { nome:"", categoria:"Altro", quantita:1, formato:"", unitaFormato:"g", soglia:1, lungaConservazione:false, urgenzaManuale:"", scadenza:"", barcode:"", note:"", ...preset };
  const opt = (v,l,sel)=>`<option value="${v}" ${String(sel)===v?"selected":""}>${l}</option>`;
  const pg = openPage({ title: isNew ? "Nuovo prodotto" : p.nome, back: isNew ? "Annulla" : VIEWS[S.view].title, action:{ label:isNew?"Aggiungi":"Salva", fn:close=>{
    const nome = $("#e-n", pg).value.trim(); if(!nome) return $("#e-n", pg).focus();
    const fields = { nome, categoria:$("#e-c", pg).value, formato:num($("#e-fm", pg).value)||"", unitaFormato:$("#e-u", pg).value,
      soglia:num($("#e-s", pg).textContent), lungaConservazione:$("#e-l", pg).checked, urgenzaManuale:$("#e-m", pg).value,
      scadenza:$("#e-d", pg).value, barcode:$("#e-b", pg).value.replace(/\s+/g,""), note:$("#e-o", pg).value.trim() };
    const q = num($("#e-q", pg).textContent);
    if(isNew){ queue("product.upsert", { id:newProdId(), origine:preset.origine||"manuale", fields:{ ...fields, quantita:q } }); toast(`${nome} aggiunto`); }
    else {
      queue("product.upsert", { id, fields });
      const diff = Math.round((q - num(S.prodotti.get(id).quantita))*1000)/1000;
      if(diff) queue("product.move", { id, delta:diff, origine:"correzione" });
      toast("Salvato");
    }
    close();
  } }, html:`
    <div class="sh"><span>Prodotto</span></div>
    <div class="section"><div class="group">
      <div class="cell"><input id="e-n" style="text-align:left;color:var(--label)" value="${esc(p.nome)}" placeholder="Nome"></div>
      <label class="cell"><span class="k">Reparto</span><select id="e-c">${[...new Set([...S.categorie, catOf(p)])].map(c=>opt(esc(c),esc(c),catOf(p))).join("")}</select></label>
      <label class="cell"><span class="k">Una confezione</span><input id="e-fm" inputmode="decimal" value="${esc(p.formato)}" placeholder="es. 500"><select id="e-u" style="flex:none;width:auto;padding-left:6px">${["g","ml","pz"].map(u=>opt(u,u,p.unitaFormato||"g")).join("")}</select></label>
    </div></div>
    <div class="sh"><span>Scorte</span></div>
    <div class="section"><div class="group">
      <div class="cell"><span class="body">In casa</span><span class="qty" id="e-q">${fmtQ(p.quantita)}</span>${stepperHtml('data-t="e-q"')}</div>
      <div class="cell"><span class="body">Scorta minima</span><span class="qty" id="e-s">${fmtQ(p.soglia)}</span>${stepperHtml('data-t="e-s"')}</div>
      <label class="cell"><span class="body">Lunga conservazione</span><input type="checkbox" class="switch" id="e-l" ${isTrue(p.lungaConservazione)?"checked":""}></label>
      <label class="cell"><span class="k">In lista</span><select id="e-m">${opt("","Automatico",p.urgenzaManuale||"")}${opt("urgente","Sempre urgente",p.urgenzaManuale)}${opt("compra","Da comprare",p.urgenzaManuale)}${opt("sconto","Solo se in offerta",p.urgenzaManuale)}${opt("nessuna","Mai",p.urgenzaManuale)}</select></label>
      <label class="cell"><span class="k">Scadenza</span><input id="e-d" type="date" value="${esc(String(p.scadenza||"").slice(0,10))}"></label>
    </div><div class="foot">Quando ne hai meno della scorta minima il prodotto entra nella lista della spesa. Se è a lunga conservazione e ne hai ancora, va tra quelli da comprare solo se in offerta.</div></div>
    <div class="sh"><span>Altro</span></div>
    <div class="section"><div class="group">
      <label class="cell"><span class="k">Codici a barre</span><input id="e-b" inputmode="numeric" value="${esc(p.barcode)}" placeholder="nessuno"></label>
      <label class="cell"><span class="k">Note</span><input id="e-o" value="${esc(p.note)}" placeholder="facoltative"></label>
    </div></div>
    ${isNew?"":`
    <div class="sh"><span>Prezzi</span></div>
    <div class="section"><div class="group" id="e-prices"></div>
      <div class="group" style="margin-top:12px">
        <label class="cell"><span class="k">Prezzo pagato</span><input id="pr-p" class="num" inputmode="decimal" placeholder="€"></label>
        <div class="cell"><span class="body">Confezioni</span><span class="qty" id="pr-q">1</span>${stepperHtml('data-t="pr-q"')}</div>
        <label class="cell"><span class="body">In offerta</span><input type="checkbox" class="switch" id="pr-o"></label>
        <button class="cell btn strong" id="pr-ok">Registra prezzo</button>
      </div><div class="foot" id="pr-v"></div></div>
    <div class="section" style="margin-top:32px"><div class="group"><button class="cell btn danger" id="e-del">Elimina prodotto</button></div></div>`}` });
  $$("[data-t]", pg).forEach(b=>b.onclick=()=>{ const t = $("#"+b.dataset.t, pg); const min = b.dataset.t==="pr-q" ? 1 : 0; t.textContent = fmtQ(Math.max(min, num(t.textContent.replace(/\./g,"")) + (b.dataset.act==="inc"?1:-1))); if(b.dataset.t==="pr-q") pv(); });
  if(isNew) setTimeout(()=>{ if(!p.nome) $("#e-n", pg).focus(); }, 350);
  function pv(){ const up = unitPrice($("#pr-p", pg).value, $("#pr-q", pg).textContent, $("#e-fm", pg).value, $("#e-u", pg).value);
    $("#pr-v", pg).innerHTML = up.value ? `${eur(up.value)}/${up.unit} · ${verdict(id, up.value) || "primo prezzo registrato"}` : ""; }
  if(!isNew){
    const drawPrices = ()=>{
      const st = priceStats(id), pr = S.prezzi.filter(x=>String(x.prodottoId)===String(id)).slice(-8).reverse();
      $("#e-prices", pg).innerHTML = (st?`<div class="cell"><span class="body">Prezzo medio</span><span class="r num">${eur(st.avg)}/${esc(st.unit)}</span></div>
        <div class="cell"><span class="body">Minimo · massimo</span><span class="r num">${eur(st.min)} · ${eur(st.max)}</span></div>`:"") +
        (pr.length ? pr.map(x=>`<div class="cell"><span class="body"><span class="t">${eur(x.prezzo)}${num(x.confezioni)>1?` per ${fmtQ(x.confezioni)}`:""}${isTrue(x.offerta)?' · <span style="color:var(--teal)">offerta</span>':""}</span><span class="s">${esc(String(x.data).slice(0,10))}${x.negozio?" · "+esc(x.negozio):""}</span></span><span class="r num">${x.prezzoUnitario?eur(x.prezzoUnitario)+"/"+esc(x.unitaPrezzo):""}</span></div>`).join("")
          : `<div class="cell"><span class="body" style="color:var(--label2)">Nessun prezzo registrato</span></div>`);
    };
    drawPrices(); pg.refresh = drawPrices;
    $("#pr-p", pg).oninput = pv;
    $("#pr-ok", pg).onclick = ()=>{
      const prezzo = num($("#pr-p", pg).value); if(!prezzo) return $("#pr-p", pg).focus();
      queue("price.add", { prodottoId:id, nome:p.nome, prezzo, confezioni:num($("#pr-q", pg).textContent)||1, offerta:$("#pr-o", pg).checked, data:nowStr() });
      $("#pr-p", pg).value = ""; $("#pr-v", pg).innerHTML = ""; toast("Prezzo registrato");
    };
    $("#e-del", pg).onclick = ()=>{ if(confirm(`Eliminare ${p.nome}?`)){ queue("product.delete", { id }); pg.close(); toast("Prodotto eliminato"); } };
  }
}

/* ---------------- SCANSIONE (schermo intero) ---------------- */
function openScanner(){
  const el = document.createElement("div"); el.className = "scan";
  el.innerHTML = `<video playsinline muted></video>
    <div class="top"><button class="round" data-x aria-label="Chiudi">${SVG.close}</button><span style="font-weight:600">Scansiona</span><span style="width:36px"></span></div>
    <div class="vf"><div class="box"></div><div class="hint" id="sc-hint">Inquadra il codice a barre o il QR</div></div>
    <div class="panel">
      <div class="row">
        <div class="seg" style="flex:1"><button data-mode="in" aria-pressed="${S.mode==="in"}">Entrata</button><button data-mode="out" aria-pressed="${S.mode==="out"}">Uscita</button></div>
        <span class="qty" id="sc-q" style="min-width:20px">${S.qty}</span>${stepperHtml('data-t="sc-q"')}
      </div>
      <div id="sc-res"></div>
      <div class="links"><button id="sc-photo">Scatta foto</button><button id="sc-type">Digita codice</button><button id="sc-man">Cerca per nome</button></div>
      <input type="file" id="sc-file" accept="image/*" capture="environment" hidden>
    </div>`;
  document.body.append(el);
  const close = ()=>{ stopCamera(); el.remove(); };
  el.close = close;
  $("[data-x]", el).onclick = close;
  $$("[data-mode]", el).forEach(b=>b.onclick=()=>{ S.mode = b.dataset.mode; $$("[data-mode]", el).forEach(x=>x.setAttribute("aria-pressed", x===b)); });
  $$("[data-t]", el).forEach(b=>b.onclick=()=>{ S.qty = Math.max(1, S.qty + (b.dataset.act==="inc"?1:-1)); $("#sc-q", el).textContent = S.qty; });
  $("#sc-photo", el).onclick = ()=>$("#sc-file", el).click();
  $("#sc-file", el).onchange = async e=>{ const f = e.target.files[0]; e.target.value=""; if(!f) return; showRes(`<span>Leggo il codice…</span>`); const c = await decodeFile(f); c ? handleCode(c) : showRes(`<span class="t">Nessun codice trovato</span><span>Riprova più vicino e con più luce, oppure digita le cifre.</span>`); };
  $("#sc-type", el).onclick = ()=>{ const c = prompt("Cifre sotto il codice a barre"); if(c && c.trim()) handleCode(c.trim()); };
  $("#sc-man", el).onclick = ()=>pickProduct(null);
  S.scanner = el;
  startCamera($("video", el));
}
function showRes(html){ const r = S.scanner && $("#sc-res", S.scanner); if(r) r.innerHTML = html ? `<div class="res">${html}</div>` : ""; }
async function startCamera(video){
  if(!navigator.mediaDevices?.getUserMedia){ $("#sc-hint").textContent = "Fotocamera non disponibile: usa Scatta foto"; return; }
  try{ S.stream = await navigator.mediaDevices.getUserMedia({ video:{ facingMode:"environment", width:{ideal:1280} }, audio:false }); }
  catch(e){ $("#sc-hint").textContent = "Accesso alla fotocamera negato: usa Scatta foto"; return; }
  video.srcObject = S.stream; await video.play().catch(()=>{});
  let detect;
  if("BarcodeDetector" in window){
    const det = new BarcodeDetector({ formats:["ean_13","ean_8","upc_a","upc_e","code_128","code_39","itf","qr_code"] });
    detect = async ()=>{ const r = await det.detect(video); return r[0]?.rawValue; };
  } else {
    try{ await loadZXing(); }catch(_){ $("#sc-hint").textContent = "Lettore non disponibile offline: digita il codice"; return; }
    const reader = new ZXing.MultiFormatReader();
    const c = document.createElement("canvas"), ctx = c.getContext("2d", { willReadFrequently:true });
    detect = async ()=>{
      if(!video.videoWidth) return null;
      // analizzo solo la zona del mirino, più veloce e più affidabile
      const w = video.videoWidth, h = video.videoHeight, cw = Math.round(w*.8), ch = Math.round(h*.5);
      c.width = cw; c.height = ch; ctx.drawImage(video, (w-cw)/2, (h-ch)/2, cw, ch, 0, 0, cw, ch);
      try{ return reader.decode(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(c)))).getText(); }catch(_){ return null; }
    };
  }
  let last = "", lastAt = 0, busy = false;
  S.scanLoop = setInterval(async ()=>{
    if(busy || !S.stream || S.paused) return; busy = true;
    try{
      const code = await detect();
      // stesso codice di nuovo solo dopo 2,5 secondi: così si possono scansionare più pezzi uguali
      if(code && (code !== last || Date.now()-lastAt > 2500)){ last = code; lastAt = Date.now(); navigator.vibrate?.(40); handleCode(code); }
    }catch(_){}
    busy = false;
  }, 220);
}
function stopCamera(){
  clearInterval(S.scanLoop); S.scanLoop = null;
  if(S.stream){ S.stream.getTracks().forEach(t=>t.stop()); S.stream = null; }
  S.scanner = null;
}
let zxP;
function loadZXing(){
  if(window.ZXing) return Promise.resolve();
  zxP = zxP || new Promise((res,rej)=>{ const s=document.createElement("script"); s.src=ZXING_URL; s.onload=res; s.onerror=()=>{ zxP=null; rej(); }; document.head.append(s); });
  return zxP;
}
async function decodeFile(file){
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 1600/Math.max(bmp.width,bmp.height));
  const c = document.createElement("canvas"); c.width=Math.round(bmp.width*k); c.height=Math.round(bmp.height*k);
  c.getContext("2d").drawImage(bmp,0,0,c.width,c.height);
  if("BarcodeDetector" in window){ try{ const r = await new BarcodeDetector().detect(c); if(r[0]) return r[0].rawValue; }catch(_){} }
  try{ await loadZXing(); return new ZXing.MultiFormatReader().decode(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(c)))).getText(); }catch(_){ return null; }
}
function findByCode(code){ return prodList().find(p=>codes(p).includes(code)); }
async function handleCode(code){
  const p = findByCode(code);
  if(p){ applyScan(p.id, "barcode"); return; }
  S.paused = true;
  showRes(`<span>Codice ${esc(code)}: cerco il prodotto…</span>`);
  let off = null;
  if(navigator.onLine && /^\d{8,14}$/.test(code)){
    try{ const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=product_name,product_name_it,brands,quantity,categories_tags`);
      const j = await r.json(); if(j.status === 1) off = j.product; }catch(_){}
  }
  const name = off ? [off.product_name_it || off.product_name, off.brands && off.brands.split(",")[0]].filter(Boolean).join(" ") : "";
  const qm = off && String(off.quantity||"").match(/([\d.,]+)\s*(kg|g|gr|l|lt|ml|cl)\b/i);
  let formato = "", unita = "g";
  if(qm){ let v = num(qm[1]); const u = qm[2].toLowerCase(); if(u==="kg"){v*=1000;} else if(u==="l"||u==="lt"){v*=1000;unita="ml";} else if(u==="cl"){v*=10;unita="ml";} else if(u==="ml") unita="ml"; formato = v; }
  S.pending = { code, nome:name, formato, unitaFormato:unita, categoria:guessCat(off) };
  showRes(`<span class="t">${name ? esc(name) : "Prodotto nuovo"}</span>
    <span>${name ? `${formato?esc(fmtQ(formato)+" "+unita)+" · ":""}non ancora in dispensa` : navigator.onLine ? "Codice non trovato nel database: inserisci il nome." : "Sei offline: inserisci il nome a mano."}</span>
    <div class="acts"><button id="sc-new">Crea prodotto</button><button id="sc-link">È un prodotto che ho già</button><button id="sc-skip">Salta</button></div>`);
  $("#sc-new").onclick = ()=>{ const pd = S.pending; openProduct(null, { nome:pd.nome, formato:pd.formato, unitaFormato:pd.unitaFormato, categoria:pd.categoria, barcode:pd.code, quantita:S.mode==="in"?S.qty:0, origine:"barcode" }); closeScanner(); };
  $("#sc-link").onclick = ()=>pickProduct(S.pending.code);
  $("#sc-skip").onclick = ()=>{ S.paused = false; showRes(""); };
}
function closeScanner(){ if(S.scanner) S.scanner.close(); S.paused = false; }
function guessCat(off){
  const t = (off && off.categories_tags || []).join(" ");
  const map = [["sauce|pesto|oil|condiment|spice|vinegar","Condimenti e spezie"],["pasta|rice|cereal|flour","Pasta, riso e cereali"],["legume|bean|lentil|chickpea","Legumi"],["dair|milk|cheese|yogurt|egg","Latticini e uova"],["meat|fish|seafood","Carne e pesce"],
    ["breakfast|biscuit|cookie|muesli","Colazione"],["canned","Conserve e scatolame"],["snack|chocolate|sweet|confection","Snack e dolci"],["beverage|drink|water|juice","Bevande"],
    ["frozen","Surgelati"],["fruit|vegetable","Frutta e verdura"]];
  for(const [re,c] of map) if(new RegExp(re).test(t)) return c;
  return "Altro";
}
function applyScan(id, origine){
  const p = S.prodotti.get(id);
  const delta = S.mode==="in" ? S.qty : -S.qty;
  if(delta<0 && num(p.quantita)<=0){ showRes(`<span class="t">${esc(p.nome)}</span><span>Risulta già a zero.</span>`); return; }
  queue("product.move", { id, delta, origine });
  S.lastScan = { id, delta };
  showRes(`<span class="t">${esc(p.nome)}</span><span>${delta>0?"+":"−"}${Math.abs(delta)} · ora ne hai ${fmtQ(S.prodotti.get(id).quantita)}</span>
    <div class="acts"><button id="sc-undo">Annulla</button></div>`);
  $("#sc-undo").onclick = ()=>{ queue("product.move", { id, delta:-delta, origine:"annulla" }); showRes(`<span>Annullato.</span>`); };
  S.paused = false;
}
/* Scelta di un prodotto esistente per nome (dallo scanner) */
function pickProduct(linkCode){
  S.paused = true;
  const sh = openSheet({ title: linkCode ? "Collega il codice" : "Cerca prodotto", html:`
    <div class="searchbar">${SVG.search}<input id="pk-q" type="search" placeholder="Nome" autocomplete="off"></div>
    <div class="section"><div class="group" id="pk-l"></div></div>
    <div class="section" style="margin-top:16px"><div class="group"><button class="cell btn" id="pk-new">Crea nuovo prodotto</button></div></div>` });
  sh.style.zIndex = 61; sh.previousElementSibling.style.zIndex = 60;
  const q = $("#pk-q", sh); setTimeout(()=>q.focus(), 350);
  const draw = ()=>{
    const t = norm(q.value);
    $("#pk-l", sh).innerHTML = prodList().filter(p=>!t || norm(p.nome).includes(t)).slice(0,8).map(p=>`<button class="cell tap" data-id="${esc(p.id)}"><span class="body"><span class="t">${esc(p.nome)}</span><span class="s">${fmtQ(p.quantita)} in casa</span></span></button>`).join("") || `<div class="cell"><span class="body" style="color:var(--label2)">Nessun prodotto</span></div>`;
    $$("[data-id]", sh).forEach(b=>b.onclick=()=>{
      const p = S.prodotti.get(b.dataset.id);
      if(linkCode) queue("product.upsert", { id:p.id, fields:{ barcode:[...codes(p), linkCode].join(",") } });
      sh.close(); applyScan(p.id, linkCode ? "barcode" : "manuale");
    });
  };
  q.oninput = draw; draw();
  $("#pk-new", sh).onclick = ()=>{ const pd = linkCode ? S.pending : {}; sh.close(); closeScanner();
    openProduct(null, { nome:pd.nome || q.value.trim(), formato:pd.formato||"", unitaFormato:pd.unitaFormato||"g", categoria:pd.categoria||"Altro", barcode:linkCode||"", quantita:S.mode==="in"?S.qty:0, origine:linkCode?"barcode":"manuale" }); };
  $("[data-x]", sh).addEventListener("click", ()=>{ S.paused = false; });
}

/* ---------------- STORICO PREZZI ---------------- */
function openPrices(){
  const pg = openPage({ title:"Prezzi", back:VIEWS[S.view].title, html:`<div id="pz"></div>` });
  const draw = ()=>{
    const rows = prodList().map(p=>({ p, st:priceStats(p.id) })).filter(x=>x.st);
    $("#pz", pg).innerHTML = !rows.length
      ? `<div class="empty"><span class="t">Ancora nessun prezzo</span>Inseriscilo quando concludi la spesa o dalla scheda di un prodotto.</div>`
      : `<p class="note" style="margin-top:16px">Prezzo medio al kg, al litro o al pezzo. La freccia confronta l'ultimo acquisto con la tua media.</p>
        <div class="section"><div class="group">${rows.map(({p,st})=>{ const d = (num(st.last.prezzoUnitario)-st.avg)/st.avg;
          const arrow = st.n<2 ? "" : d>0.05 ? `<span style="color:var(--red)">▲ ${Math.round(d*100)}%</span>` : d<-0.05 ? `<span style="color:var(--green)">▼ ${Math.round(-d*100)}%</span>` : `<span>=</span>`;
          return `<button class="cell tap" data-id="${esc(p.id)}"><span class="body"><span class="t">${esc(p.nome)}</span><span class="s num">media ${eur(st.avg)}/${esc(st.unit)} · min ${eur(st.min)}</span></span><span class="r num">${arrow}</span>${SVG.chev}</button>`; }).join("")}</div></div>`;
    $$("[data-id]", pg).forEach(b=>b.onclick=()=>openProduct(b.dataset.id));
  };
  draw(); pg.refresh = draw;
}

/* ---------------- IMPOSTAZIONI ---------------- */
function openSettings(){
  const pg = openPage({ title:"Impostazioni", back:VIEWS[S.view].title, html:`
    <div class="sh"><span>Foglio Google</span></div>
    <div class="section"><div class="group">
      <label class="cell"><span class="k">URL script</span><input id="s-url" value="${esc(S.cfg.url)}" placeholder="…/exec" autocomplete="off" spellcheck="false"></label>
      <label class="cell"><span class="k">Token</span><input id="s-tok" value="${esc(S.cfg.token)}" autocomplete="off" spellcheck="false" placeholder="incolla qui"></label>
      <button class="cell btn strong" id="s-save">Collega</button>
    </div><div class="foot" id="s-msg">URL e token si ottengono seguendo ISTRUZIONI.md. Vanno inseriti una volta su ogni dispositivo.</div></div>
    <div class="sh"><span>Stato</span></div>
    <div class="section"><div class="group" id="s-state"></div></div>
    <div class="section" style="margin-top:20px"><div class="group">
      <button class="cell btn" id="s-sync">Sincronizza adesso</button>
      <button class="cell btn" id="s-exp">Esporta copia dei dati</button>
    </div></div>
    <p class="note">Scorte ${VERSION}</p>` });
  const drawState = ()=>{
    const [k,t] = statusInfo();
    $("#s-state", pg).innerHTML = [["Stato", `<span class="dot ${k}" style="display:inline-block;margin-right:6px"></span>${esc(t)}`], ["Utente", esc(S.cfg.user||"–")], ["Prodotti", S.prodotti.size],
      ["Modifiche in attesa", S.outbox.length], ["Ultima sincronizzazione", S.lastSync ? new Date(S.lastSync).toLocaleString("it-IT",{dateStyle:"short",timeStyle:"short"}) : "mai"]]
      .map(([a,b])=>`<div class="cell"><span class="body">${a}</span><span class="r">${b}</span></div>`).join("");
  };
  drawState(); pg.refresh = drawState;
  $("#s-save", pg).onclick = async ()=>{
    const url = $("#s-url", pg).value.trim(), token = $("#s-tok", pg).value.trim(), msg = $("#s-msg", pg);
    if(!/^https:\/\/script\.google\.com\/.+\/exec$/.test(url) && !/^http:\/\/localhost(:\d+)?\/mock\/exec$/.test(url)){ msg.textContent = "L'URL deve iniziare con https://script.google.com/ e finire con /exec."; return; }
    const prev = { ...S.cfg }; S.cfg.url = url; S.cfg.token = token;
    msg.textContent = "Mi collego…";
    try{ const j = await api({ action:"ping" }); S.cfg.user = j.user; await kvSet("cfg", S.cfg); msg.textContent = `Collegato come ${j.user}.`; sync(); }
    catch(e){ S.cfg = prev; msg.textContent = e.code==="unauthorized" ? "Token non valido." : "Script non raggiungibile: controlla l'URL e che l'accesso del deployment sia “Chiunque”."; }
  };
  $("#s-sync", pg).onclick = ()=>sync();
  $("#s-exp", pg).onclick = ()=>{
    const blob = new Blob([JSON.stringify({ prodotti:[...S.prodotti.values()], lista:[...S.lista.values()], prezzi:S.prezzi, outbox:S.outbox }, null, 1)], { type:"application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `scorte-${today()}.json`; a.click();
  };
}

/* ---------------- avvio ---------------- */
async function init(){
  const [st, ob, cfg] = await Promise.all([kvGet("state"), kvGet("outbox"), kvGet("cfg")]);
  if(cfg) S.cfg = { ...S.cfg, ...cfg };
  if(st){ loadState(st); S.lastSync = st.lastSync || null; }
  if(Array.isArray(ob)) S.outbox = ob;
  try{ const v = localStorage.getItem("scorte.view"); if(VIEWS[v]) S.view = v; }catch(_){}
  $$("#seg button").forEach(b=>b.onclick=()=>go(b.dataset.v));
  $("#btn-settings").onclick = openSettings;
  $("#btn-prices").onclick = openPrices;
  $("#sync").onclick = ()=>{ if(!S.cfg.url) openSettings(); else sync(); };
  $("#btn-add").onclick = ()=> S.view==="lista" ? openListAdd() : openProduct(null);
  $("#btn-scan").onclick = openScanner;
  go(S.view); setStatus();
  if(!S.cfg.url && !S.prodotti.size) setTimeout(()=>toast("Collega il foglio Google dalle impostazioni (•••)"), 600);
  window.addEventListener("online", ()=>{ setStatus(); sync(); });
  window.addEventListener("offline", setStatus);
  document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState==="visible") sync(); else if(S.scanner) closeScanner(); });
  setInterval(()=>{ if(document.visibilityState==="visible") sync(); }, 120000);
  sync();
  if("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(()=>{});
}
init();
})();
