/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** MCP 父插件设置页：服务器状态、已注册工具总览、外部服务器 JSON 配置。 */
import type { PluginContext } from "../shared/context.ts";
import { errorMessage, escapeHtml, jsonReply, readBody } from "../shared/http.ts";
import type { Snapshot } from "./hub.ts";
import type { LanProxyPublicConfig } from "./lan-proxy.ts";

export type ParentSnapshot = Snapshot & { lanProxy?: LanProxyPublicConfig };

export const BASE = "/plugins/mcp/";

const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'";

const STYLE = [
  ":root{color-scheme:light dark}",
  "*{box-sizing:border-box}",
  "body{margin:0;font:14px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;background:Canvas;color:CanvasText}",
  "main{max-width:1080px;margin:0 auto;padding:22px 18px 64px}",
  "header{display:flex;gap:10px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap}",
  "h1{font-size:20px;margin:0 0 4px}",
  "h2{font-size:15px;margin:0 0 8px}",
  ".muted{color:GrayText}",
  ".card{border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;padding:14px 16px;margin:14px 0}",
  ".row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}",
  ".grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px 16px}",
  ".field label{display:block;margin:10px 0 4px;font-weight:600}",
  "label.inline{display:flex;align-items:center;gap:6px;font-weight:500;margin:8px 0;cursor:pointer}",
  "input[type=text],input[type=password],input[type=number]{width:100%;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:Canvas;color:CanvasText;font:inherit}",
  "input[type=checkbox]{width:16px;height:16px}",
  "button{padding:8px 14px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:color-mix(in srgb,CanvasText 8%,Canvas);color:CanvasText;font:inherit;cursor:pointer}",
  "button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}",
  "button:disabled{opacity:.5;cursor:default}",
  "table{width:100%;border-collapse:collapse;font-size:13px}",
  "th,td{text-align:left;padding:6px 8px;border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent);vertical-align:top}",
  "th{font-weight:600;white-space:nowrap}",
  ".ok{color:#1a7f37}.bad{color:#cf222e}.warn{color:#9a6700}.muted2{color:GrayText}",
  ".hint{font-size:12px;color:GrayText;margin-top:4px}",
  "code{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all}",
  "textarea{width:100%;min-height:260px;padding:10px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:Canvas;color:CanvasText;font:12px/1.55 ui-monospace,Consolas,monospace}",
  ".badge{display:inline-block;padding:0 6px;border-radius:6px;font-size:11px;line-height:18px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent)}",
  ".b-ready{color:#1a7f37}.b-error{color:#cf222e}.b-connecting{color:#9a6700}.b-off{color:GrayText}",
  ".msg{margin:8px 0;font-size:13px;min-height:20px}",
  ".tool-desc{font-size:12px;color:GrayText;margin-top:2px;white-space:pre-wrap;word-break:break-word}",
  "details{margin:10px 0}",
  "summary{cursor:pointer;font-weight:600}",
].join("");

const SCRIPT = [
  "const BASE=" + JSON.stringify(BASE) + ";",
  "const $=(id)=>document.getElementById(id);",
  "const esc=(v)=>String(v==null?'':v).replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));",
  "const STATE_LABEL={ready:'已就绪',connecting:'连接中',error:'失败',disabled:'已停用',unconfigured:'未配置'};",
  "let dirty=false;let lanDirty=false;let busy=false;let pollTimer=null;let lastStateKey='';",
  "function setMsg(text,kind){const el=$('msg');el.textContent=text||'';el.className='msg '+(kind||'');}",
  "function setLanMsg(text,kind){const el=$('lanMsg');el.textContent=text||'';el.className='msg '+(kind||'');}",
  "function applyLan(lp,servers){if(!lp)return;if(!lanDirty){$('lanEnabled').checked=lp.enabled===true;$('lanHost').value=lp.host||'';$('lanPort').value=lp.port||8790;$('lanKey').value='';$('lanClearKey').checked=false;}$('lanKey').placeholder=lp.hasKey?'已保存密钥，留空保持不变':'尚未保存密钥';$('lanKeyState').textContent=lp.hasKey?'已保存密钥（不会回传页面）。':'尚未保存密钥。';let text='未启用';if(lp.enabled){const s=(servers||[]).find(x=>x.id==='lan');if(!s)text='已启用，等待连接代理…';else{text='代理状态：'+(STATE_LABEL[s.state]||s.state)+' · 已发现 '+(s.toolCount||0)+' 个工具'+(s.error?' · '+s.error:'')+(s.lastError?' · 最近错误：'+s.lastError:'');}}$('lanState').textContent=text;}",
  "async function post(path,body){const r=await fetch(BASE+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})});let data=null;try{data=await r.json();}catch{}if(!r.ok||!data||data.ok===false){throw new Error((data&&data.error)||('HTTP '+r.status));}return data;}",
  "function stateClass(state){return state==='ready'?'b-ready':state==='error'?'b-error':state==='connecting'?'b-connecting':'b-off';}",
  "function renderServers(servers){const box=$('servers');if(!servers||!servers.length){box.innerHTML='<p class=\"hint\">还没有 MCP 服务器。内置 github / gitlab 子插件启用后会自动出现在这里；外部服务器在下方 JSON 中添加。</p>';return;}let rows='';for(const s of servers){let note='';if(s.detail)note+='<div>'+esc(s.detail)+'</div>';if(s.error)note+='<div class=\"bad\">'+esc(s.error)+'</div>';if(s.lastError)note+='<div class=\"warn\">最近错误：'+esc(s.lastError)+'</div>';if(s.serverInfo&&(s.serverInfo.name||s.serverInfo.version))note+='<div class=\"hint\">服务：'+esc(s.serverInfo.name||'')+' '+(s.serverInfo.version?('v'+esc(s.serverInfo.version)):'')+(s.protocolVersion?' · 协议 '+esc(s.protocolVersion):'')+'</div>';rows+='<tr><td>'+(s.source==='builtin'?'内置':'外部')+'</td><td><code>'+esc(s.id)+'</code>'+(s.name&&s.name!==s.id?'<div class=\"hint\">'+esc(s.name)+'</div>':'')+'</td><td>'+esc(s.transport)+'</td><td><span class=\"badge '+stateClass(s.state)+'\">'+esc(STATE_LABEL[s.state]||s.state)+'</span></td><td>'+esc(s.toolCount)+'</td><td>'+note+'</td></tr>';}box.innerHTML='<table><thead><tr><th>来源</th><th>服务器</th><th>传输</th><th>状态</th><th>工具</th><th>说明</th></tr></thead><tbody>'+rows+'</tbody></table>';}",
  "function renderTools(data){const tools=data.tools||[];$('toolCount').textContent=String(tools.length);const box=$('toolsBox');if(!tools.length){box.innerHTML='<p class=\"hint\">当前没有注册任何 MCP 工具。请先在内置子插件页填写令牌，或在下方添加并启用外部服务器。</p>';}else{let rows='';for(const t of tools){rows+='<tr><td><code>'+esc(t.name)+'</code></td><td>'+esc(t.serverId)+'</td><td><span class=\"badge\">'+esc(t.danger)+'</span></td><td>'+esc(t.description)+'</td></tr>';}box.innerHTML='<table><thead><tr><th>WL 工具名</th><th>服务器</th><th>权限</th><th>描述</th></tr></thead><tbody>'+rows+'</tbody></table>';}if(data.skipped&&data.skipped.length){let rows='';for(const s of data.skipped)rows+='<tr><td><code>'+esc(s.name)+'</code></td><td>'+esc(s.error)+'</td></tr>';box.innerHTML+='<p class=\"hint bad\">以下工具未能注册（通常是与其它插件工具重名）：</p><table><tbody>'+rows+'</tbody></table>';}if(data.configErrors&&data.configErrors.length){box.innerHTML+='<p class=\"hint bad\">配置警告：'+esc(data.configErrors.join('；'))+'</p>';}}",
  "function applyStatus(data,forceConfig){if(data.config){const text=JSON.stringify(data.config,null,2);if(forceConfig||!dirty){$('configText').value=text;dirty=false;}}applyLan(data.lanProxy||null,data.servers||[]);renderServers(data.servers||[]);renderTools(data);const connecting=(data.servers||[]).some(s=>s.state==='connecting');clearTimeout(pollTimer);if(connecting){pollTimer=setTimeout(()=>refresh(false),1000);}}",
  "async function refresh(force){try{const data=await post('status',{});applyStatus(data,false);}catch(e){if(force)setMsg(e.message||'读取状态失败','bad');}}",
  "async function save(){if(busy)return;let parsed;try{parsed=JSON.parse($('configText').value||'{}');}catch(e){setMsg('配置不是合法 JSON：'+e.message,'bad');return;}busy=true;setButtons(true);setMsg('正在保存并重连…','');try{const data=await post('save',{json:$('configText').value});dirty=false;applyStatus(data,true);setMsg('已保存，正在连接外部服务器。','ok');}catch(e){setMsg(e.message||'保存失败','bad');}finally{busy=false;setButtons(false);}}",
  "async function saveLan(){if(busy)return;busy=true;setButtons(true);setLanMsg('正在保存并连接…','');try{const data=await post('lan/save',{enabled:$('lanEnabled').checked,host:$('lanHost').value.trim(),port:Number($('lanPort').value),key:$('lanKey').value,clearKey:$('lanClearKey').checked});lanDirty=false;applyStatus(data,false);setLanMsg('已保存，正在连接局域网代理并发现工具…','ok');}catch(e){setLanMsg(e.message||'保存失败','bad');}finally{busy=false;setButtons(false);}}",
  "async function reloadConfig(){if(busy)return;busy=true;setButtons(true);setMsg('正在重连…','');try{const data=await post('reload',{});dirty=false;applyStatus(data,true);setMsg('已重新读取配置并重连。','ok');}catch(e){setMsg(e.message||'重连失败','bad');}finally{busy=false;setButtons(false);}}",
  "function setButtons(disabled){for(const id of ['saveBtn','reloadBtn','refreshBtn','lanSaveBtn'])$(id).disabled=disabled;if(!busy){$('saveBtn').disabled=!dirty;}}",
  "$('saveBtn').onclick=save;$('reloadBtn').onclick=reloadConfig;$('refreshBtn').onclick=()=>refresh(true);$('lanSaveBtn').onclick=saveLan;$('configText').addEventListener('input',()=>{dirty=true;$('saveBtn').disabled=false;});for(const id of ['lanEnabled','lanHost','lanPort','lanKey','lanClearKey']){$(id).addEventListener('input',()=>{lanDirty=true;});$(id).addEventListener('change',()=>{lanDirty=true;});}",
  "refresh(true);setInterval(()=>{if(!busy&&!document.hidden)refresh(false);},5000);",
].join("\n");

export function renderParentPage(): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MCP 服务器</title><style>${STYLE}</style></head><body><main>
<header><div><h1>MCP 服务器</h1>
<p class="muted">连接外部 MCP 服务器（stdio / Streamable HTTP / SSE）和局域网 MCP 代理，把工具注册给 WhaleLife；内置 GitHub、GitLab 两个子插件 MCP 服务器。</p></div>
<div class="row"><button id="refreshBtn" type="button">刷新状态</button><button id="reloadBtn" type="button">重新连接</button><button id="saveBtn" class="primary" type="button" disabled>保存并重连</button></div></header>
<p id="msg" class="msg"></p>
<section class="card"><h2>服务器</h2><div id="servers"><p class="hint">正在读取状态…</p></div>
<p class="hint">内置服务器在「插件管理」展开 MCP 服务器下的子插件 GitHub / GitLab 中填写令牌与管理权限；这里只显示它们的连接状态和已注册工具。</p></section>
<section class="card"><h2>局域网 MCP 代理</h2>
<p class="hint">在运行 MCP 代理的机器上启动代理后，这里填写 IP/域名、端口、访问密钥即可连接；保存后会自动发现代理聚合的所有本地 MCP 工具并注册到 WhaleLife，机器人即可直接看到并调用。</p>
<label class="inline"><input id="lanEnabled" type="checkbox"> 启用局域网 MCP 代理连接</label>
<div class="grid">
<div class="field"><label for="lanHost">IP / 域名</label><input id="lanHost" type="text" placeholder="192.168.1.11 或 mcp.example.lan"><p class="hint">代理所在机器的局域网 IP 或域名；支持 <code>https://</code> 前缀。</p></div>
<div class="field"><label for="lanPort">端口</label><input id="lanPort" type="number" min="1" max="65535" step="1" placeholder="8790"><p class="hint">代理监听端口（默认 8790）。</p></div>
<div class="field"><label for="lanKey">访问密钥</label><input id="lanKey" type="password" autocomplete="off" placeholder="尚未保存密钥"><p id="lanKeyState" class="hint"></p></div>
</div>
<label class="inline"><input id="lanClearKey" type="checkbox"> 清除已保存的密钥</label>
<p id="lanState" class="hint"></p>
<div class="row"><button id="lanSaveBtn" class="primary" type="button">保存并连接</button></div>
<p id="lanMsg" class="msg"></p>
</section>
<section class="card"><h2>已注册工具（共 <span id="toolCount">0</span> 个）</h2>
<p class="hint">工具名格式为 <code>mcp__&lt;服务器 id&gt;__&lt;工具名&gt;</code>。MCP 标注为只读的工具（readOnlyHint）在「询问」权限档位可直接调用；其余工具需要完整执行权限，或按服务器配置 <code>danger</code> 覆盖。</p>
<div id="toolsBox"></div></section>
<section class="card"><h2>外部服务器配置（JSON）</h2>
<p class="hint">保存后写入插件 <code>data/config.json</code> 并立即重连。支持 <code>{"servers":[...]}</code> 数组写法或常见的 <code>{"mcpServers":{"id":{...}}}</code> 对象写法。服务器 <code>id</code> 只能包含字母、数字、下划线和短横线，且不能使用保留名 <code>github</code> / <code>gitlab</code> / <code>lan</code>。</p>
<textarea id="configText" spellcheck="false" placeholder='{\n  "servers": [\n    {\n      "id": "filesystem",\n      "transport": "stdio",\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/workspace"],\n      "env": {},\n      "danger": "auto",\n      "timeoutSeconds": 60\n    },\n    {\n      "id": "docs",\n      "transport": "http",\n      "url": "http://127.0.0.1:3001/mcp",\n      "headers": { "Authorization": "Bearer ..." }\n    }\n  ]\n}'></textarea>
<p class="hint">字段：<code>transport</code>（<code>stdio</code> / <code>http</code> / <code>sse</code>）；stdio 用 <code>command</code>、<code>args</code>、<code>env</code>、<code>cwd</code>；http/sse 用 <code>url</code>、<code>headers</code>；可选 <code>enabled</code>、<code>danger</code>（<code>auto</code> 仅只读工具为 safe，其它为 ask；亦可设 <code>safe</code> / <code>ask</code> / <code>full</code>）、<code>timeoutSeconds</code>、<code>connectTimeoutSeconds</code>、<code>allowedTools</code>、<code>blockedTools</code>（支持 <code>*</code>）、<code>maxResultChars</code>。</p>
<p class="hint"><code>env</code> / <code>headers</code> 的值保存后只以 •••••• 回显；不改动就保持原值。stdio 服务器会以 WhaleLife 插件进程权限在本机执行命令，只添加你信任的服务器。</p>
</section>
</main><script>${SCRIPT}</script></body></html>`;
}

export type ParentPageOptions = {
  snapshot(): Promise<ParentSnapshot>;
  saveConfigText(text: string): Promise<void>;
  saveLanProxy(input: unknown): Promise<void>;
  reloadConfig(): Promise<void>;
};

export function registerParentPage(ctx: PluginContext, options: ParentPageOptions): void {
  ctx.web.page(
    BASE,
    async (_req: any, res: any) => {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": CSP,
      });
      res.end(renderParentPage());
    },
    { title: "MCP 服务器", settings: true, navigation: true },
  );

  ctx.web.api(BASE + "status", async (_req: any, res: any) => {
    try {
      jsonReply(res, 200, await options.snapshot());
    } catch (error) {
      jsonReply(res, 500, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "save", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 256 * 1024);
      const text = body && typeof body.json === "string" ? body.json : typeof body?.config === "object" ? JSON.stringify(body.config) : "";
      if (!text.trim()) throw new Error("缺少配置 JSON（json 字段）");
      await options.saveConfigText(text);
      jsonReply(res, 200, await options.snapshot());
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "lan/save", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 64 * 1024);
      await options.saveLanProxy(body);
      jsonReply(res, 200, await options.snapshot());
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(BASE + "reload", async (_req: any, res: any) => {
    try {
      await options.reloadConfig();
      jsonReply(res, 200, await options.snapshot());
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });
}

// escapeHtml 仍导出给其它页面复用；避免未使用告警。
export { escapeHtml };
