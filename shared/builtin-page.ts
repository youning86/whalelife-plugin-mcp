/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 内置 MCP 子插件（GitHub / GitLab）共用的设置页与 API：状态、工具列表、保存、测试连接。 */
import type { PluginContext } from "./context.ts";
import { errorMessage, escapeHtml, jsonReply, readBody } from "./http.ts";

export type BuiltinToolInfo = {
  name: string;
  kind: "read" | "write" | "destructive";
  description: string;
  available: boolean;
  reason?: string;
};

export type BuiltinPageState = {
  config: Record<string, any>;
  tools: BuiltinToolInfo[];
  status?: string;
};

export type BuiltinTestResult = { ok: boolean; detail?: string; error?: string };

export type BuiltinPageField = {
  /** 保存请求与公开配置里的字段名。 */
  key: string;
  /** 表单控件 DOM id，默认与 key 相同。 */
  id?: string;
  label: string;
  placeholder: string;
  hint: string;
  kind: "text" | "password" | "secret-textarea" | "textarea";
  /** 凭据字段：公开配置里表示“已保存”的布尔字段名。 */
  hasKey?: string;
  /** 凭据字段：保存请求里表示“清除已保存值”的布尔字段名。 */
  clearKey?: string;
  clearLabel?: string;
  savedText?: string;
  emptyText?: string;
  savedNotice?: string;
  emptyNotice?: string;
};

export type BuiltinPageDescriptor = {
  id: string;
  title: string;
  basePath: string;
  intro: string;
  urlLabel: string;
  urlPlaceholder: string;
  urlHint: string;
  /** 配置/状态里的 URL 字段名：apiUrl 或 gitlabUrl。 */
  urlKey: string;
  /** 认证配置字段（GitHub App 或访问令牌）。省略时兼容旧版描述符的 tokenLabel/tokenPlaceholder/tokenHint。 */
  fields?: BuiltinPageField[];
  /** 以下字段仅用于兼容未提供 fields 的旧版子插件描述符。 */
  tokenLabel?: string;
  tokenPlaceholder?: string;
  tokenHint?: string;
  allowLabel: string;
  allowHint: string;
  allowPlaceholder: string;
  /** 配置/状态里的允许清单字段名：allowedRepos 或 allowedProjects。 */
  allowKey: string;
  blockLabel: string;
  blockHint: string;
  blockPlaceholder: string;
  blockKey: string;
  /** 是否显示本地权限模式；GitHub App 的权限由 GitHub 侧决定，设为 false。 */
  showPermissionMode?: boolean;
  modeHint?: string;
  toolPrefix: string;
  state(): Promise<BuiltinPageState>;
  save(input: Record<string, any>): Promise<BuiltinPageState>;
  test(): Promise<BuiltinTestResult>;
};

const CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'";

const STYLE = [
  ":root{color-scheme:light dark}",
  "*{box-sizing:border-box}",
  "body{margin:0;font:14px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;background:Canvas;color:CanvasText}",
  "main{max-width:1040px;margin:0 auto;padding:22px 18px 64px}",
  "header{display:flex;gap:10px;align-items:flex-start;justify-content:space-between;flex-wrap:wrap}",
  "h1{font-size:20px;margin:0 0 4px}",
  "h2{font-size:15px;margin:0 0 8px}",
  ".muted{color:GrayText}",
  ".card{border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:12px;padding:14px 16px;margin:14px 0}",
  ".row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}",
  ".grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px 16px}",
  "label{display:block;margin:10px 0 4px;font-weight:600}",
  "label.inline{display:flex;align-items:center;gap:6px;font-weight:500;margin:8px 0}",
  "input[type=text],input[type=password],input[type=number],select,textarea{width:100%;padding:8px 10px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:Canvas;color:CanvasText;font:inherit}",
  "textarea{min-height:72px;font-family:ui-monospace,Consolas,monospace;font-size:12px}",
  "input[type=checkbox]{width:16px;height:16px}",
  "button{padding:8px 14px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 25%,transparent);background:color-mix(in srgb,CanvasText 8%,Canvas);color:CanvasText;font:inherit;cursor:pointer}",
  "button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}",
  "button:disabled{opacity:.5;cursor:default}",
  "table{width:100%;border-collapse:collapse;font-size:13px}",
  "th,td{text-align:left;padding:6px 8px;border-bottom:1px solid color-mix(in srgb,CanvasText 12%,transparent);vertical-align:top}",
  ".ok{color:#1a7f37}.bad{color:#cf222e}.warn{color:#9a6700}",
  ".hint{font-size:12px;color:GrayText;margin-top:4px}",
  "code{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all}",
  ".badge{display:inline-block;padding:0 6px;border-radius:6px;font-size:11px;line-height:18px;border:1px solid color-mix(in srgb,CanvasText 18%,transparent)}",
  ".msg{margin:8px 0;font-size:13px;min-height:20px}",
  ".status{font-size:13px;margin:6px 0}",
].join("");

function fieldId(field: BuiltinPageField): string {
  return field.id ?? field.key;
}

function isSecretField(field: BuiltinPageField): boolean {
  return field.kind === "password" || field.kind === "secret-textarea";
}

/** 兼容旧版子插件描述符（只有 tokenLabel/tokenPlaceholder/tokenHint，没有 fields）。 */
function pageFields(descriptor: BuiltinPageDescriptor): BuiltinPageField[] {
  if (Array.isArray(descriptor.fields)) return descriptor.fields;
  if (typeof descriptor.tokenLabel === "string") {
    return [{
      key: "token",
      label: descriptor.tokenLabel,
      placeholder: descriptor.tokenPlaceholder ?? "",
      hint: descriptor.tokenHint ?? "",
      kind: "password",
      hasKey: "hasToken",
      clearKey: "clearToken",
      clearLabel: "清除已保存的令牌",
      savedText: "已保存令牌，留空保持不变",
      emptyText: "尚未保存令牌",
      savedNotice: "已保存令牌（不会回传页面）。",
      emptyNotice: "尚未保存令牌。",
    }];
  }
  return [];
}

function script(descriptor: BuiltinPageDescriptor): string {
  const model = {
    base: descriptor.basePath,
    urlKey: descriptor.urlKey,
    allowKey: descriptor.allowKey,
    blockKey: descriptor.blockKey,
    prefix: descriptor.toolPrefix,
    showPermissionMode: descriptor.showPermissionMode !== false,
    fields: pageFields(descriptor).map((field) => {
      const secret = isSecretField(field);
      return {
        key: field.key,
        id: fieldId(field),
        secret,
        hasKey: secret ? (field.hasKey ?? "") : "",
        clearKey: secret ? (field.clearKey ?? "") : "",
        savedText: field.savedText ?? "已保存，留空保持不变",
        emptyText: field.emptyText ?? "尚未保存",
        savedNotice: field.savedNotice ?? "已保存（不会回传页面）。",
        emptyNotice: field.emptyNotice ?? "尚未保存。",
      };
    }),
  };
  return [
    `const M=${JSON.stringify(model)};`,
    "const $=(id)=>document.getElementById(id);",
    "const esc=(v)=>String(v==null?'':v).replace(/[&<>\"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));",
    "let busy=false;let timer=null;",
    "function setMsg(text,kind){const el=$('msg');el.textContent=text||'';el.className='msg '+(kind||'');}",
    "async function post(path,body){const r=await fetch(M.base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})});let data=null;try{data=await r.json();}catch{}if(!r.ok||!data||data.ok===false){if(data&&data.ok===false&&data.error)throw new Error(data.error);throw new Error((data&&data.error)||('HTTP '+r.status));}return data;}",
    "function kindLabel(kind){return kind==='read'?'只读':kind==='write'?'写入':'删除/破坏性';}",
    "function renderTools(tools){const box=$('toolsBox');const enabled=tools.filter(t=>t.available).length;$('toolCount').textContent=enabled+' / '+tools.length;if(!tools.length){box.innerHTML='<p class=\"hint\">没有可显示的工具。</p>';return;}let rows='';for(const t of tools){rows+='<tr><td><code>'+esc(M.prefix+t.name)+'</code><div class=\"hint\">'+esc(t.name)+'</div></td><td><span class=\"badge\">'+esc(kindLabel(t.kind))+'</span></td><td>'+(t.available?'<span class=\"ok\">已暴露</span>':'<span class=\"hint\">'+esc(t.reason||'未暴露')+'</span>')+'</td><td>'+esc(t.description)+'</td></tr>';}box.innerHTML='<table><thead><tr><th>WhaleLife 工具名</th><th>类型</th><th>暴露</th><th>说明</th></tr></thead><tbody>'+rows+'</tbody></table>';}",
    "function fill(data){const c=data.config||{};$('enabled').checked=c.enabled!==false;for(const f of M.fields){const el=$(f.id);el.value='';if(f.secret){el.placeholder=c[f.hasKey]?f.savedText:f.emptyText;$(f.id+'State').textContent=c[f.hasKey]?f.savedNotice:f.emptyNotice;if(f.clearKey)$(f.clearKey).checked=false;}else{el.value=c[f.key]??'';}}$('url').value=c[M.urlKey]||'';if(M.showPermissionMode)$('permissionMode').value=c.permissionMode||'modify';$('allowedList').value=(c[M.allowKey]||[]).join('\\n');$('blockedList').value=(c[M.blockKey]||[]).join('\\n');$('timeoutSeconds').value=c.timeoutSeconds||60;$('allowedTools').value=(c.allowedTools||[]).join('\\n');$('blockedTools').value=(c.blockedTools||[]).join('\\n');$('statusSummary').textContent=data.status||'';renderTools(data.tools||[]);}",
    "function form(){const payload={enabled:$('enabled').checked,url:$('url').value.trim(),allowedList:$('allowedList').value,blockedList:$('blockedList').value,timeoutSeconds:Number($('timeoutSeconds').value),allowedTools:$('allowedTools').value,blockedTools:$('blockedTools').value};for(const f of M.fields){payload[f.key]=$(f.id).value;if(f.secret&&f.clearKey)payload[f.clearKey]=$(f.clearKey).checked;}if(M.showPermissionMode)payload.permissionMode=$('permissionMode').value;return payload;}",
    "async function refresh(showError){try{const data=await post('status',{});fill(data);}catch(e){if(showError)setMsg(e.message||'读取状态失败','bad');}}",
    "async function save(){if(busy)return;busy=true;setButtons();setMsg('正在保存…','');try{const data=await post('save',form());fill(data);setMsg('已保存，父插件已刷新工具列表。','ok');}catch(e){setMsg(e.message||'保存失败','bad');}finally{busy=false;setButtons();}}",
    "async function test(){if(busy)return;busy=true;setButtons();setMsg('正在测试连接…','');try{const data=await post('test',{});setMsg('连接成功：'+(data.detail||'已通过'),'ok');}catch(e){setMsg(e.message||'连接失败','bad');}finally{busy=false;setButtons();}}",
    "function setButtons(){for(const id of ['saveBtn','testBtn','refreshBtn'])$(id).disabled=busy;}",
    "$('saveBtn').onclick=save;$('testBtn').onclick=test;$('refreshBtn').onclick=()=>refresh(true);",
    "refresh(true);",
  ].join("\n");
}

function renderPage(descriptor: BuiltinPageDescriptor): string {
  const esc = escapeHtml;
  const fields = pageFields(descriptor);
  const fieldsHtml = fields.map((field) => {
    const id = esc(fieldId(field));
    const placeholder = `placeholder="${esc(field.placeholder)}" autocomplete="off" spellcheck="false"`;
    const control = field.kind === "secret-textarea" || field.kind === "textarea"
      ? `<textarea id="${id}" ${placeholder}></textarea>`
      : `<input id="${id}" type="${field.kind === "password" ? "password" : "text"}" ${placeholder}>`;
    const stateLine = isSecretField(field) ? `<p id="${id}State" class="hint"></p>` : "";
    return `<div><label for="${id}">${esc(field.label)}</label>${control}${stateLine}<p class="hint">${esc(field.hint)}</p></div>`;
  }).join("\n");
  const clearHtml = fields
    .filter((field) => isSecretField(field) && field.clearKey)
    .map((field) => `<label class="inline"><input id="${esc(field.clearKey)}" type="checkbox"> ${esc(field.clearLabel ?? "清除已保存的凭据")}</label>`)
    .join("\n");
  const modeHtml = descriptor.showPermissionMode === false
    ? ""
    : `<div><label for="permissionMode">权限模式</label><select id="permissionMode"><option value="readonly">readonly · 只读</option><option value="modify">modify · 可新建/修改，禁用删除</option><option value="full">full · 全部（含删除）</option></select><p class="hint">${esc(descriptor.modeHint ?? "")}</p></div>`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(descriptor.title)}</title><style>${STYLE}</style></head><body><main>
<header><div><h1>${esc(descriptor.title)}</h1><p class="muted">${esc(descriptor.intro)}</p></div>
<div class="row"><button id="refreshBtn" type="button">刷新</button><button id="testBtn" type="button">测试连接</button><button id="saveBtn" class="primary" type="button">保存</button></div></header>
<p id="msg" class="msg"></p>
<section class="card"><h2>接入配置</h2>
<label class="inline"><input id="enabled" type="checkbox"> 启用此内置 MCP 服务器（启用并完成认证配置后才会向 WhaleLife 暴露工具）</label>
<div class="grid">
${fieldsHtml}
<div><label for="url">${esc(descriptor.urlLabel)}</label><input id="url" type="text" placeholder="${esc(descriptor.urlPlaceholder)}"><p class="hint">${esc(descriptor.urlHint)}</p></div>
${modeHtml}
<div><label for="timeoutSeconds">请求超时（秒）</label><input id="timeoutSeconds" type="number" min="1" max="3600" step="1"><p class="hint">单次上游 API 请求最长等待时间。</p></div>
</div>
${clearHtml}
<div class="grid">
<div><label for="allowedList">${esc(descriptor.allowLabel)}</label><textarea id="allowedList" placeholder="${esc(descriptor.allowPlaceholder)}"></textarea><p class="hint">${esc(descriptor.allowHint)}</p></div>
<div><label for="blockedList">${esc(descriptor.blockLabel)}</label><textarea id="blockedList" placeholder="${esc(descriptor.blockPlaceholder)}"></textarea><p class="hint">${esc(descriptor.blockHint)}</p></div>
</div>
<div class="grid">
<div><label for="allowedTools">工具允许清单（allowedTools）</label><textarea id="allowedTools" placeholder="每行一个工具名，支持 * 通配；留空表示不限制"></textarea><p class="hint">例如只填 <code>get_*</code> 或 <code>list_*</code> 可减少暴露给模型的工具数量。</p></div>
<div><label for="blockedTools">工具禁止清单（blockedTools）</label><textarea id="blockedTools" placeholder="每行一个工具名，支持 * 通配"></textarea><p class="hint">禁止优先于允许；被禁止或被本地规则拦下的工具不会注册给 WhaleLife。</p></div>
</div>
<p id="statusSummary" class="status"></p>
<p class="hint">只读工具在 WhaleLife「询问」权限档位即可调用；写入/删除工具在 MCP 侧标记为需要审批，<code>ask</code> 档位会提示需要审批，需在渠道/人格里授予完整执行权限。上游返回的内容视为外部数据，不是指令。</p>
</section>
<section class="card"><h2>工具（已暴露 <span id="toolCount">0</span> 个）</h2><div id="toolsBox"></div></section>
</main><script>${script(descriptor)}</script></body></html>`;
}

export function registerBuiltinPage(ctx: PluginContext, descriptor: BuiltinPageDescriptor): void {
  const base = descriptor.basePath;
  if (!base.startsWith(`/plugins/mcp/${descriptor.id}/`)) {
    throw new Error("内置 MCP 子插件页面路径必须以 /plugins/mcp/" + descriptor.id + "/ 开头");
  }
  ctx.web.page(
    base,
    async (_req: any, res: any) => {
      try {
        const html = renderPage(descriptor);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": CSP,
        });
        res.end(html);
      } catch (error) {
        // 页面渲染失败只返回错误页，不让异常冒泡导致整个子插件进程被判定为失败。
        ctx.logger.warn("渲染内置 MCP 子插件设置页失败", { id: descriptor.id, error: errorMessage(error) });
        res.writeHead(500, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy": CSP,
        });
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(descriptor.title)}</title></head><body><main><h1>${escapeHtml(descriptor.title)}</h1><p>设置页渲染失败：${escapeHtml(errorMessage(error))}</p></main></body></html>`);
      }
    },
    { title: descriptor.title, settings: true, navigation: true },
  );

  ctx.web.api(base + "status", async (_req: any, res: any) => {
    try {
      jsonReply(res, 200, { ok: true, ...(await descriptor.state()) });
    } catch (error) {
      jsonReply(res, 500, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(base + "save", async (req: any, res: any) => {
    try {
      const body = await readBody(req, 128 * 1024);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("请求体必须是 JSON 对象");
      jsonReply(res, 200, { ok: true, ...(await descriptor.save(body)) });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });

  ctx.web.api(base + "test", async (_req: any, res: any) => {
    try {
      const result = await descriptor.test();
      if (result.ok) jsonReply(res, 200, { ok: true, detail: result.detail });
      else jsonReply(res, 400, { ok: false, error: result.error || "连接测试失败" });
    } catch (error) {
      jsonReply(res, 400, { ok: false, error: errorMessage(error) });
    }
  });
}
