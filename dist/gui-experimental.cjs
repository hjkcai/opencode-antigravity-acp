"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const r=require("solid-js/web"),c=require("solid-js"),N=require("@opencode/plugin/gui"),ze=require("@opencode/plugin/rpc"),pe={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},H={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:{anyOf:[{type:"string"},{type:"null"}]},connected:{type:"boolean"},busy:{type:"boolean"},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:{anyOf:[{type:"string"},{type:"null"}]},cooldownUntil:{anyOf:[{type:"number"},{type:"null"}]}},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","modelCount","relayedToolCount","lastError","cooldownUntil"],additionalProperties:!1},Te=ze.Rpc.define({id:"antigravity-acp",methods:{getState:{input:pe,output:H},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]}},required:["sessionID","mode"],additionalProperties:!1},output:H},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:H},resetSession:{input:pe,output:H},setTabOpen:{input:{type:"object",properties:{sessionID:{type:"string"},windowID:{type:"string",minLength:1},open:{type:"boolean"}},required:["sessionID","windowID","open"],additionalProperties:!1},output:{type:"object",additionalProperties:!1}},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:H},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}}},events:{}});var qe=r.template("<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div></div><div class=agy-actions>"),je=r.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),Oe=r.template("<span class=agy-check-icon aria-hidden=true>"),Re=r.template("<button type=button class=agy-seg-btn><span>");const Ue="antigravity-acp",V=1e4,R={auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},Fe=["auto","accept-edits","default","plan"];function Z(o){if(o instanceof Error)return o.message;if(typeof o=="string")return o;try{const y=JSON.stringify(o);return y===void 0?String(o):y}catch{return String(o)}}const Le=`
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
`,Be=N.Plugin.define({setup(o){o.add(N.Style,Le);const y=e=>e.server.client.rpc(Te),J=new Map,E=new Set,A=new Map,h=new Set,P=new Map,_=new Map,Q=new Map,z=new Map,S=new Map,fe=globalThis.crypto.randomUUID(),M=new Map,U=new Map,T=e=>{const t=(Q.get(e)??0)+1;return Q.set(e,t),t},$=e=>{let t=J.get(e);return t||(t=c.createSignal(void 0),J.set(e,t)),t},I=e=>({location:e.location,signal:o.signal}),K=(e,t,n)=>{const i=e.key,d=(U.get(i)??Promise.resolve()).then(async()=>{const g=AbortSignal.timeout(V);await y(e).setTabOpen({sessionID:e.id,windowID:fe,open:t},{location:e.location,signal:n?AbortSignal.any([n,g]):g})}).catch(()=>{});U.set(i,d),d.then(()=>{U.get(i)===d&&U.delete(i)})},be=e=>{z.set(e,T(e)),E.delete(e),h.delete(e),A.delete(e),S.delete(e),clearTimeout(P.get(e)),P.delete(e),_.delete(e),J.get(e)?.[1](void 0)};c.createEffect(()=>{const e=new Set(o.tabs.list().map(n=>n.key)),t=o.sessions.list();for(const n of t){if(!e.has(n.tab)||!n.location||n.pending)continue;const i=n.location,s=n.server.client,d=M.get(n.key),g=d?.session.location,p=g?.directory!==i.directory||g?.workspaceID!==i.workspaceID;if(d?.tab===n.tab&&!p&&d.session.server.client===s)continue;const v={id:n.id,key:n.key,location:i,server:{client:s}};d&&p&&K(d.session,!1,o.signal),M.set(n.key,{tab:n.tab,session:v}),K(v,!0,o.signal)}for(const[n,i]of M)e.has(i.tab)||(M.delete(n),K(i.session,!1,o.signal),c.untrack(()=>be(n)))});const F=(e,t,n)=>{const i=e.key;if(o.signal.aborted||n<(z.get(i)??0))return;z.set(i,n);const[s,d]=$(i),g=c.untrack(s);E.add(i),A.delete(i),d(t),g?.starting&&!t.starting&&!t.connected&&h.delete(i),t.starting||_.delete(i),t.starting&&c.untrack(()=>W(e))},q=(e,t=!1)=>{if(!e.location||o.signal.aborted)return Promise.resolve();const n=e.key;if(!t){if(E.has(n)||S.has(n))return Promise.resolve();const d=A.get(n);if(d!==void 0&&Date.now()-d<V)return Promise.resolve()}const i=T(n),s=y(e).getState({sessionID:e.id},I(e)).then(d=>{F(e,d,i)}).catch(()=>{o.signal.aborted||i<(z.get(n)??0)||(A.set(n,Date.now()),E.delete(n),$(n)[1](null))});return S.set(n,s),s.finally(()=>{S.get(n)===s&&S.delete(n)}),s},ve=e=>{const t=e.key;if(E.has(t)||S.has(t))return;const n=A.get(t);n!==void 0&&Date.now()-n<V||queueMicrotask(()=>{c.untrack(()=>q(e))})},ye=e=>{if(!e.location||o.signal.aborted)return;const t=e.key,n=A.get(t);if(n!==void 0&&Date.now()-n<V)return;if(h.has(t)){const s=c.untrack(()=>$(t)[0]());if(s?.connected||s?.starting)return;h.delete(t)}h.add(t);const i=T(t);Promise.resolve(U.get(t)).then(()=>{if(!(o.signal.aborted||!h.has(t)))return y(e).warmSession({sessionID:e.id},I(e))}).then(s=>{if(!(!s||o.signal.aborted||!h.has(t))){if(i<(z.get(t)??0)){M.has(t)&&q(e,!0);return}!s.starting&&!s.connected&&h.delete(t),F(e,s,i)}}).catch(()=>{h.delete(t)})},W=e=>{const t=e.key;if(o.signal.aborted||P.has(t))return;const n=_.get(t)??0;_.set(t,n+1);const i=Math.min(1500*Math.pow(2,n),12e3);P.set(t,setTimeout(()=>{if(P.delete(t),o.signal.aborted)return;if(!c.untrack(()=>$(t)[0]())?.starting){_.delete(t);return}const d=()=>q(e,!0),g=S.get(t);(g?g.then(d,d):d()).finally(()=>{if(o.signal.aborted)return;c.untrack(()=>$(t)[0]())?.starting&&c.untrack(()=>W(e))})},i))};function me(e){const t=c.createUniqueId(),[n,i]=c.createSignal(null),[s,d]=c.createSignal(!1),[g,p]=c.createSignal(!1),[v,j]=c.createSignal(null),[he,ee]=c.createSignal(Date.now()),k=()=>$(e.session.key)[0]();c.createEffect(()=>{const a=e.session;a.location&&c.untrack(()=>q(a,!0))}),c.createEffect(()=>{const a=k()?.cooldownUntil;if(!a||a<=Date.now())return;ee(Date.now());const l=setInterval(()=>{const f=Date.now();ee(f),f>=a&&clearInterval(l)},1e3);c.onCleanup(()=>clearInterval(l))});const te=()=>k()?.mode??"auto",L=()=>k()?.codeModeEnabled??!0,X=()=>{const a=k()?.cooldownUntil;if(!a)return 0;const l=a-he();return l>0?Math.ceil(l/1e3):0},we=()=>{const a=k();return a?.busy||a?.starting?"busy":X()>0?"cooldown":a===null||a?.lastError?"error":a?.connected?"connected":"idle"},xe=()=>{const a=k();if(a===null)return"Unavailable";if(a?.busy)return"Running";if(a?.starting)return"Starting...";const l=X();return l>0?`Cooldown · ${l}s`:a?.lastError?"Error":a?.connected?"Connected":"Standby"},Ce=()=>{const a=v();if(a)return{tone:"danger",text:a};const l=X(),f=k();if(l>0)return{tone:"warning",text:`Circuit breaker paused requests for ${l}s after upstream API error${f?.lastError?`: ${f.lastError}`:"."}`};if(f?.lastError)return{tone:"danger",text:f.lastError}},ne=()=>{const a=k();return a?a.codeModeEnabled?a.relayedToolCount>0?`Code Mode (${a.relayedToolCount})`:"Code Mode":"Pure ACP":"Code Mode"},ke=async a=>{if(n()!==null||te()===a)return;const l=e.session;if(!l.location)return;j(null),i(a);const f=T(l.key);try{const w=await y(l).setMode({sessionID:l.id,mode:a},I(l));F(l,w,f)}catch(w){j(Z(w))}finally{i(null)}},ae=async a=>{if(s()||L()===a)return;const l=e.session;if(!l.location)return;j(null),d(!0);const f=T(l.key);try{const w=await y(l).setCodeMode({sessionID:l.id,codeModeEnabled:a},I(l));F(l,w,f),o.toast.show({title:"ACP mode updated",description:a?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})}catch(w){j(Z(w))}finally{d(!1)}},Se=async()=>{if(g())return;const a=e.session;if(a.location){j(null),p(!0);try{const l=await y(a).reloadModels({},I(a));q(a,!0),o.toast.show({title:"Antigravity models refreshed",description:`${l.modelCount} models available`,variant:"success"})}catch(l){j(Z(l))}finally{p(!1)}}},re=`${t}-mode`,oe=`${t}-bridge`;return(()=>{var a=qe(),l=a.firstChild,f=l.firstChild,w=f.firstChild,Ae=w.nextSibling,Pe=f.nextSibling,Me=Pe.firstChild,Y=l.nextSibling,se=Y.firstChild,$e=se.firstChild,ie=se.nextSibling,le=Y.nextSibling,de=le.firstChild,ce=de.firstChild,Ie=ce.nextSibling,ue=de.nextSibling,O=ue.firstChild,De=O.firstChild,B=O.nextSibling,Ee=B.firstChild,_e=le.nextSibling;return r.insert(Ae,xe),r.insert(Me,ne),r.insert(a,r.createComponent(c.Show,{get when(){return Ce()},children:u=>(()=>{var x=je(),D=x.firstChild,m=D.nextSibling;return r.insert(D,r.createComponent(o.ui.Icon,{get name(){return u().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),r.insert(m,()=>u().text),r.effect(C=>{var b=u().tone,G=u().text;return b!==C.e&&r.setAttribute(x,"data-tone",C.e=b),G!==C.t&&r.setAttribute(x,"title",C.t=G),C},{e:void 0,t:void 0}),x})()}),Y),r.setAttribute($e,"id",re),r.setAttribute(ie,"aria-labelledby",re),r.insert(ie,r.createComponent(c.For,{each:Fe,children:u=>{const x=()=>te()===u,D=()=>n()===u;return(()=>{var m=Re(),C=m.firstChild;return m.$$click=()=>{ke(u)},r.insert(C,()=>R[u]),r.insert(m,r.createComponent(c.Show,{get when(){return!D()},get fallback(){return r.createComponent(o.ui.Loader,{size:"small"})},get children(){return r.createComponent(c.Show,{get when(){return x()},get children(){var b=Oe();return r.insert(b,r.createComponent(o.ui.Icon,{name:"check-small",size:"small"})),b}})}}),null),r.effect(b=>{var G=x(),ge=n()!==null;return G!==b.e&&r.setAttribute(m,"aria-pressed",b.e=G),ge!==b.t&&(m.disabled=b.t=ge),b},{e:void 0,t:void 0}),m})()}})),r.setAttribute(ce,"id",oe),r.insert(Ie,ne),r.setAttribute(ue,"aria-labelledby",oe),O.$$click=()=>{ae(!1)},r.insert(O,r.createComponent(c.Show,{get when(){return r.memo(()=>!!s())()&&L()},get children(){return r.createComponent(o.ui.Loader,{size:"small"})}}),De),B.$$click=()=>{ae(!0)},r.insert(B,r.createComponent(c.Show,{get when(){return r.memo(()=>!!s())()&&!L()},get children(){return r.createComponent(o.ui.Loader,{size:"small"})}}),Ee),r.insert(_e,r.createComponent(o.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return g()},class:"agy-action-btn",onClick:()=>{Se()},get children(){return`Models (${k()?.modelCount??9})`}})),r.effect(u=>{var x=we(),D=!L(),m=s(),C=L(),b=s();return x!==u.e&&r.setAttribute(w,"data-state",u.e=x),D!==u.t&&r.setAttribute(O,"aria-pressed",u.t=D),m!==u.a&&(O.disabled=u.a=m),C!==u.o&&r.setAttribute(B,"aria-pressed",u.o=C),b!==u.i&&(B.disabled=u.i=b),u},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),a})()}return o.add(N.ComposerPill,{id:"controls",order:-10,show(e){if(e.screen.composer.model()?.providerID!==Ue)return;const n=e.session;if(!n.location)return;const[i]=c.untrack(()=>$(n.key));ve(n),c.untrack(()=>ye(n));const s=i(),d=s?.mode??"auto",g=!!(s?.cooldownUntil&&s.cooldownUntil>Date.now());s?.starting&&c.untrack(()=>W(n));let p=`ACP · ${R[d]}`,v;return s===null?(p="ACP · Unavailable",v="danger"):s?.busy?(p=`ACP · ${R[d]} · Running`,v="success"):s?.starting?p=`ACP · ${R[d]} · Starting...`:g?(p="ACP · Cooldown",v="warning"):s?.lastError?(p=`ACP · ${R[d]} · Error`,v="danger"):s?.connected&&(p=`ACP · ${R[d]} · Connected`,v="success"),{icon:"brain",label:p,title:"Antigravity ACP",tone:v}},menu:e=>me(e)}),o.add(N.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",section:"session",slash:{name:"agy-reset"},enabled:!!o.sessions.current()?.location,run:async()=>{const e=o.sessions.current();if(!e?.location)return;const t=T(e.key),n=await y(e).resetSession({sessionID:e.id},I(e));F(e,n,t),o.toast.show({title:"Antigravity ACP session reset",variant:"success"})}})),o.add(N.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},enabled:!!o.sessions.current()?.location,run:async()=>{const e=o.sessions.current();if(!e?.location)return;const t=await y(e).reloadModels({},I(e));q(e,!0),o.toast.show({title:"Antigravity models refreshed",description:`${t.modelCount} models available`,variant:"success"})}})),()=>{for(const{session:e}of M.values())K(e,!1);M.clear(),J.clear(),E.clear(),A.clear(),h.clear(),Q.clear(),z.clear(),S.clear();for(const e of P.values())clearTimeout(e);P.clear(),_.clear()}}});r.delegateEvents(["click"]);exports.default=Be;
