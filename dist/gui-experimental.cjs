"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const n=require("solid-js/web"),l=require("solid-js"),B=require("@opencode/plugin/gui"),$e=require("@opencode/plugin/rpc"),ce={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},L={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:{anyOf:[{type:"string"},{type:"null"}]},connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:{anyOf:[{type:"string"},{type:"null"}]},cooldownUntil:{anyOf:[{type:"number"},{type:"null"}]}},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil"],additionalProperties:!1},Ee=$e.Rpc.define({id:"antigravity-acp",methods:{getState:{input:ce,output:L},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]}},required:["sessionID","mode"],additionalProperties:!1},output:L},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:L},resetSession:{input:ce,output:L},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:L},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}}},events:{}});var Ie=n.template("<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div></div><div class=agy-actions>"),_e=n.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),De=n.template("<span class=agy-check-icon aria-hidden=true>"),ze=n.template("<button type=button class=agy-seg-btn><span>");const Re="antigravity-acp",Q=1e4,_={auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},je=["auto","accept-edits","default","plan"];function W(r){if(r instanceof Error)return r.message;if(typeof r=="string")return r;try{const v=JSON.stringify(r);return v===void 0?String(r):v}catch{return String(r)}}const qe=`
.agy-pop {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 4px 4px;
  box-sizing: border-box;
  color: var(--v2-text-text-base, #fafafa);
  font-family: var(--v2-font-family-sans, ui-sans-serif, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 18px;
  letter-spacing: -0.04px;
  font-variant-numeric: tabular-nums;
}

.agy-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-status-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.agy-dot {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  border-radius: 999px;
  background: var(--v2-text-text-faint, #777777);
}
.agy-dot[data-state="connected"] { background: var(--v2-state-fg-success, #4ade80); }
.agy-dot[data-state="busy"] {
  background: var(--v2-state-fg-info, #60a5fa);
  animation: agy-pulse 1.5s ease-in-out infinite;
}
.agy-dot[data-state="cooldown"] { background: var(--v2-state-fg-warning, #f59e0b); }
.agy-dot[data-state="error"] { background: var(--v2-state-fg-danger, #f87171); }

@keyframes agy-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
:root[data-motion="reduce"] .agy-dot[data-state="busy"] { animation: none; }
@media (prefers-reduced-motion: reduce) {
  .agy-dot[data-state="busy"] { animation: none; }
}

.agy-status-text {
  font-size: 12.5px;
  font-weight: 530;
  color: var(--v2-text-text-base, #fafafa);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agy-meta-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.agy-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-muted, #aeaeae);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}

.agy-alert {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 12px;
  line-height: 16px;
  word-break: break-word;
  border: 0.5px solid var(--v2-state-border-danger, rgba(248, 113, 113, 0.3));
  background: var(--v2-state-bg-danger, rgba(127, 29, 29, 0.35));
  color: var(--v2-state-fg-danger, #fca5a5);
}
.agy-alert[data-tone="warning"] {
  border-color: var(--v2-state-border-warning, rgba(245, 158, 11, 0.35));
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
}
.agy-alert-icon {
  flex-shrink: 0;
  margin-top: 1px;
}
.agy-alert-body {
  min-width: 0;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agy-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agy-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.agy-sec-title {
  font-size: 11px;
  font-weight: 530;
  line-height: 15px;
  color: var(--v2-text-text-faint, #888888);
  user-select: none;
}

.agy-sec-badge {
  font-size: 11px;
  font-weight: 500;
  line-height: 15px;
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.agy-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-block-size: 30px;
  padding: 5px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  background: var(--v2-background-bg-base, #161616);
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 480;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease, border-color 100ms ease, color 100ms ease;
}
.agy-seg-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-seg-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  border-color: var(--v2-border-border-strong, rgba(255, 255, 255, 0.2));
  color: var(--v2-text-text-base, #fafafa);
  font-weight: 540;
}
.agy-seg-btn[aria-pressed="true"] .agy-check-icon {
  color: var(--v2-state-fg-success, #4ade80);
}
.agy-seg-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-seg-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-bridge-seg {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-bridge-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-block-size: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
.agy-bridge-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-bridge-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  box-shadow: var(--v2-elevation-elements, inset 0 0 0 0.5px rgba(255, 255, 255, 0.14));
  font-weight: 540;
}
.agy-bridge-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-bridge-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding-top: 8px;
  border-top: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-action-btn {
  width: 100%;
  min-width: 0;
  justify-content: center;
}
`,Oe=B.Plugin.define({setup(r){r.add(B.Style,qe);const v=e=>e.server.client.rpc(Ee),N=new Map,D=new Set,$=new Map,k=new Set,z=new Map,R=new Map,H=new Map,G=new Map,S=new Map,j=e=>{const t=(H.get(e)??0)+1;return H.set(e,t),t},A=e=>{let t=N.get(e);return t||(t=l.createSignal(void 0),N.set(e,t)),t},M=e=>({location:e.location,signal:r.signal}),q=(e,t,o)=>{const c=e.key;if(r.signal.aborted||o<(G.get(c)??0))return;G.set(c,o);const[i,u]=A(c),x=l.untrack(i);D.add(c),$.delete(c),u(t),x?.starting&&!t.starting&&!t.connected&&k.delete(c),t.starting||R.delete(c),t.starting&&l.untrack(()=>J(e))},O=(e,t=!1)=>{if(!e.location||r.signal.aborted)return Promise.resolve();const o=e.key;if(!t){if(D.has(o)||S.has(o))return Promise.resolve();const u=$.get(o);if(u!==void 0&&Date.now()-u<Q)return Promise.resolve()}const c=j(o),i=v(e).getState({sessionID:e.id},M(e)).then(u=>{q(e,u,c)}).catch(()=>{r.signal.aborted||c<(G.get(o)??0)||($.set(o,Date.now()),D.delete(o),A(o)[1](null))});return S.set(o,i),i.finally(()=>{S.get(o)===i&&S.delete(o)}),i},ue=e=>{const t=e.key;if(D.has(t)||S.has(t))return;const o=$.get(t);o!==void 0&&Date.now()-o<Q||queueMicrotask(()=>{l.untrack(()=>O(e))})},ge=e=>{if(!e.location||r.signal.aborted)return;const t=e.key,o=$.get(t);if(o!==void 0&&Date.now()-o<Q)return;if(k.has(t)){const i=l.untrack(()=>A(t)[0]());if(i?.connected||i?.starting)return;k.delete(t)}k.add(t);const c=j(t);v(e).warmSession({sessionID:e.id},M(e)).then(i=>{r.signal.aborted||(!i.starting&&!i.connected&&k.delete(t),q(e,i,c))}).catch(()=>{k.delete(t)})},J=e=>{const t=e.key;if(r.signal.aborted||z.has(t))return;const o=R.get(t)??0;R.set(t,o+1);const c=Math.min(1500*Math.pow(2,o),12e3);z.set(t,setTimeout(()=>{if(z.delete(t),r.signal.aborted)return;if(!l.untrack(()=>A(t)[0]())?.starting){R.delete(t);return}const u=()=>O(e,!0),x=S.get(t);(x?x.then(u,u):u()).finally(()=>{if(r.signal.aborted)return;l.untrack(()=>A(t)[0]())?.starting&&l.untrack(()=>J(e))})},c))};function pe(e){const t=l.createUniqueId(),[o,c]=l.createSignal(null),[i,u]=l.createSignal(!1),[x,f]=l.createSignal(!1),[w,E]=l.createSignal(null),[fe,X]=l.createSignal(Date.now()),C=()=>A(e.session.key)[0]();l.createEffect(()=>{const a=e.session;a.location&&l.untrack(()=>O(a,!0))}),l.createEffect(()=>{const a=C()?.cooldownUntil;if(!a||a<=Date.now())return;X(Date.now());const s=setInterval(()=>{const g=Date.now();X(g),g>=a&&clearInterval(s)},1e3);l.onCleanup(()=>clearInterval(s))});const Y=()=>C()?.mode??"auto",T=()=>C()?.codeModeEnabled??!0,K=()=>{const a=C()?.cooldownUntil;if(!a)return 0;const s=a-fe();return s>0?Math.ceil(s/1e3):0},be=()=>{const a=C();return a?.busy||a?.starting?"busy":K()>0?"cooldown":a===null||a?.lastError?"error":a?.connected?"connected":"idle"},ve=()=>{const a=C();if(a===null)return"Unavailable";if(a?.busy)return"Running";if(a?.starting)return"Starting...";const s=K();return s>0?`Cooldown · ${s}s`:a?.lastError?"Error":a?.connected?"Connected":"Standby"},ye=()=>{const a=w();if(a)return{tone:"danger",text:a};const s=K(),g=C();if(s>0)return{tone:"warning",text:`Circuit breaker paused requests for ${s}s after upstream API error${g?.lastError?`: ${g.lastError}`:"."}`};if(g?.lastError)return{tone:"danger",text:g.lastError}},Z=()=>{const a=C();return a?a.codeModeEnabled?a.relayedToolCount>0?`Code Mode (${a.relayedToolCount})`:"Code Mode":"Pure ACP":"Code Mode"},me=async a=>{if(o()!==null||Y()===a)return;const s=e.session;if(!s.location)return;E(null),c(a);const g=j(s.key);try{const y=await v(s).setMode({sessionID:s.id,mode:a},M(s));q(s,y,g)}catch(y){E(W(y))}finally{c(null)}},ee=async a=>{if(i()||T()===a)return;const s=e.session;if(!s.location)return;E(null),u(!0);const g=j(s.key);try{const y=await v(s).setCodeMode({sessionID:s.id,codeModeEnabled:a},M(s));q(s,y,g),r.toast.show({title:"ACP mode updated",description:a?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})}catch(y){E(W(y))}finally{u(!1)}},he=async()=>{if(x())return;const a=e.session;if(a.location){E(null),f(!0);try{const s=await v(a).reloadModels({},M(a));O(a,!0),r.toast.show({title:"Antigravity models refreshed",description:`${s.modelCount} models available`,variant:"success"})}catch(s){E(W(s))}finally{f(!1)}}},te=`${t}-mode`,ae=`${t}-bridge`;return(()=>{var a=Ie(),s=a.firstChild,g=s.firstChild,y=g.firstChild,xe=y.nextSibling,we=g.nextSibling,Ce=we.firstChild,V=s.nextSibling,ne=V.firstChild,ke=ne.firstChild,re=ne.nextSibling,oe=V.nextSibling,se=oe.firstChild,ie=se.firstChild,Se=ie.nextSibling,le=se.nextSibling,I=le.firstChild,Ae=I.firstChild,U=I.nextSibling,Me=U.firstChild,Pe=oe.nextSibling;return n.insert(xe,ve),n.insert(Ce,Z),n.insert(a,n.createComponent(l.Show,{get when(){return ye()},children:d=>(()=>{var m=_e(),P=m.firstChild,b=P.nextSibling;return n.insert(P,n.createComponent(r.ui.Icon,{get name(){return d().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),n.insert(b,()=>d().text),n.effect(h=>{var p=d().tone,F=d().text;return p!==h.e&&n.setAttribute(m,"data-tone",h.e=p),F!==h.t&&n.setAttribute(m,"title",h.t=F),h},{e:void 0,t:void 0}),m})()}),V),n.setAttribute(ke,"id",te),n.setAttribute(re,"aria-labelledby",te),n.insert(re,n.createComponent(l.For,{each:je,children:d=>{const m=()=>Y()===d,P=()=>o()===d;return(()=>{var b=ze(),h=b.firstChild;return b.$$click=()=>{me(d)},n.insert(h,()=>_[d]),n.insert(b,n.createComponent(l.Show,{get when(){return!P()},get fallback(){return n.createComponent(r.ui.Loader,{size:"small"})},get children(){return n.createComponent(l.Show,{get when(){return m()},get children(){var p=De();return n.insert(p,n.createComponent(r.ui.Icon,{name:"check-small",size:"small"})),p}})}}),null),n.effect(p=>{var F=m(),de=o()!==null;return F!==p.e&&n.setAttribute(b,"aria-pressed",p.e=F),de!==p.t&&(b.disabled=p.t=de),p},{e:void 0,t:void 0}),b})()}})),n.setAttribute(ie,"id",ae),n.insert(Se,Z),n.setAttribute(le,"aria-labelledby",ae),I.$$click=()=>{ee(!1)},n.insert(I,n.createComponent(l.Show,{get when(){return n.memo(()=>!!i())()&&T()},get children(){return n.createComponent(r.ui.Loader,{size:"small"})}}),Ae),U.$$click=()=>{ee(!0)},n.insert(U,n.createComponent(l.Show,{get when(){return n.memo(()=>!!i())()&&!T()},get children(){return n.createComponent(r.ui.Loader,{size:"small"})}}),Me),n.insert(Pe,n.createComponent(r.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return x()},class:"agy-action-btn",onClick:()=>{he()},get children(){return`Models (${C()?.modelCount??9})`}})),n.effect(d=>{var m=be(),P=!T(),b=i(),h=T(),p=i();return m!==d.e&&n.setAttribute(y,"data-state",d.e=m),P!==d.t&&n.setAttribute(I,"aria-pressed",d.t=P),b!==d.a&&(I.disabled=d.a=b),h!==d.o&&n.setAttribute(U,"aria-pressed",d.o=h),p!==d.i&&(U.disabled=d.i=p),d},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),a})()}return r.add(B.ComposerPill,{id:"controls",order:-10,show(e){if(e.screen.composer.model()?.providerID!==Re)return;const o=e.session;if(!o.location)return;const[c]=l.untrack(()=>A(o.key));ue(o),l.untrack(()=>ge(o));const i=c(),u=i?.mode??"auto",x=!!(i?.cooldownUntil&&i.cooldownUntil>Date.now());i?.starting&&l.untrack(()=>J(o));let f=`ACP · ${_[u]}`,w;return i===null?(f="ACP · Unavailable",w="danger"):i?.busy?(f=`ACP · ${_[u]} · Running`,w="success"):i?.starting?f=`ACP · ${_[u]} · Starting...`:x?(f="ACP · Cooldown",w="warning"):i?.lastError?(f=`ACP · ${_[u]} · Error`,w="danger"):i?.connected&&(f=`ACP · ${_[u]} · Connected`,w="success"),{icon:"brain",label:f,title:"Antigravity ACP",tone:w}},menu:e=>pe(e)}),r.add(B.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},enabled:!!r.sessions.current()?.location,run:async()=>{const e=r.sessions.current();if(!e?.location)return;const t=j(e.key),o=await v(e).resetSession({sessionID:e.id},M(e));q(e,o,t),r.toast.show({title:"Antigravity ACP session reset",variant:"success"})}})),r.add(B.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},enabled:!!r.sessions.current()?.location,run:async()=>{const e=r.sessions.current();if(!e?.location)return;const t=await v(e).reloadModels({},M(e));O(e,!0),r.toast.show({title:"Antigravity models refreshed",description:`${t.modelCount} models available`,variant:"success"})}})),()=>{N.clear(),D.clear(),$.clear(),k.clear(),H.clear(),G.clear(),S.clear();for(const e of z.values())clearTimeout(e);z.clear(),R.clear()}}});n.delegateEvents(["click"]);exports.default=Oe;
