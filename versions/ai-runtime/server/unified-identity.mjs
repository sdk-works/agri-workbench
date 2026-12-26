/** Canonical greenhouse identity; no local password or shared service token. */
const fail = (message, status = 403) => { throw Object.assign(Error(message), {status}); };
const DEPTS = {"种植管理":"dep-planting", "农业物联网":"dep-iot", "农业销售":"dep-sales", "设计":"dep-design"};
export function requestToken(req) {
  const header = req.headers?.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7);
  return String(req.headers?.cookie || "").split(";").map(x=>x.trim())
    .find(x=>x.startsWith("jy_platform_session="))?.slice(20) || null;
}

export function createUnifiedIdentity({repo, env={}, fetchImpl=fetch, legacyLinks={}}) {
  const enabled = env.UNIFIED_PLATFORM_ENABLED === "true";
  const base = String(env.UNIFIED_AUTH_BASE || "").replace(/\/$/, "");
  if (enabled) {
    const u = new URL(base);
    if (u.username || u.password || u.search || u.hash || (u.protocol !== "https:" &&
        !(u.protocol === "http:" && ["127.0.0.1","localhost","[::1]"].includes(u.hostname)))) {
      throw Error("Unified auth must use HTTPS or loopback HTTP");
    }
  }
  const requests = new WeakMap();
  const live = new Map(); // Tokens remain in memory only, never written to AI storage.
  async function canonical(token) {
    if (!token || token.length > 256) fail("请先登录统一平台",401);
    let res;
    try {
      res=await fetchImpl(base+"/api/v1/platform/principal", {headers:{Authorization:"Bearer "+token},
        redirect:"error", signal:AbortSignal.timeout(5000)});
    } catch { fail("统一身份服务暂时不可用",503); }
    if (!res.ok) fail(res.status===401?"统一登录已失效":"统一账号未获授权",res.status===401?401:403);
    const p=await res.json();
    if (!p.active || !p.id || !p.company_id || p.scope_complete!==true ||
        !Array.isArray(p.capabilities) || !Array.isArray(p.ai_domains)) fail("统一身份响应不完整",502);
    return p;
  }
  function accountKey(p) {
    const link=Object.hasOwn(legacyLinks,p.id) ? legacyLinks[p.id] : null;
    if (!link) return {tenant:"company:"+p.company_id,id:"cloud:"+p.id,linked:false};
    if (!link.tenant || !link.id || link.companyId!==p.company_id)
      fail("旧账号公司映射冲突",403);
    return {...link,linked:true};
  }
  async function materialize(p,token) {
    const {tenant,id,linked}=accountKey(p);
    const domains=linked ? p.ai_domains : p.ai_domains.filter(d=>DEPTS[d]);
    let role=p.ai_role;
    if (!['employee','expert','manager','admin'].includes(role)) fail("统一 AI 角色无效",502);
    if (role==='admin' && p.role!=='super_admin' && !p.capabilities.includes('ai.models')) fail("无效的 AI 管理员授权",403);
    if (role==='employee' && p.capabilities.includes('ai.review')) role='expert';
    if (role!=='admin' && p.capabilities.includes('ai.team')) role='manager';
    const fields={id,tenant,username:p.username,name:p.username,role,domains,
      dept_ids:domains.map(d=>tenant+'-'+DEPTS[d]),scope_all:false,active:true,
      identity_source:'unified',cloud_user_id:p.id,unified_capabilities:p.capabilities};
    const user=await repo.transaction(async db=>{
      const old=await db.get('users',id,tenant);
      if (linked && (!old || old.active===false || (old.cloud_user_id && old.cloud_user_id!==p.id)))
        fail('旧账号不可用或已绑定',403);
      if(!linked && old && old.identity_source!=='unified') fail('账号映射冲突，请联系管理员',409);
      if (linked) {
        const dept_ids=[];
        for (const did of old.dept_ids || []) {
          const dept=await db.get('departments',did,tenant);
          if (domains.includes(dept?.name) || domains.some(domain=>DEPTS[domain] &&
              (did===DEPTS[domain] || did.endsWith('-'+DEPTS[domain])))) dept_ids.push(did);
        }
        return {...old,...fields,name:old.name || fields.name,dept_ids};
      }
      for(const [name,key] of Object.entries(DEPTS)) {
        const did=tenant+'-'+key;
        if(!(await db.get('departments',did,tenant))) await db.put('departments',{
          id:did,tenant,name,active:true,created_at:new Date().toISOString()});
      }
      const next={...old,...fields};
      if(!old || JSON.stringify(fields)!==JSON.stringify(Object.fromEntries(Object.keys(fields).map(k=>[k,old[k]]))))
        await db.put('users',next);
      return next;
    });
    if(live.size>10000) live.clear();
    live.set(id,{token,tenant});
    return user;
  }
  async function userFor(req) {
    if (!enabled) return null;
    if(!requests.has(req)) requests.set(req,(async()=>{
      const token=requestToken(req);
      if(!token) return null;
      return materialize(await canonical(token),token);
    })());
    return requests.get(req);
  }
  async function revalidate(user,capability='ai.chat') {
    const session=live.get(user?.id);
    if(!session || session.tenant!==user.tenant) fail('请重新登录后提交任务',401);
    const p=await canonical(session.token);
    const key=accountKey(p);
    if(key.id!==user.id || key.tenant!==user.tenant || p.id!==user.cloud_user_id) fail('账号归属已改变',403);
    if(!p.capabilities.includes(capability)) fail('该功能授权已撤销',403);
    return materialize(p,session.token);
  }
  async function read(user,path,options={}) {
    const session=live.get(user?.id);
    if(!session || session.tenant!==user.tenant) fail('请先登录统一平台',401);
    const res=await fetchImpl(base+'/api/v1'+path,{...options,headers:{Authorization:'Bearer '+session.token},
      redirect:'error',signal:AbortSignal.timeout(10000)});
    if(!res.ok) fail(res.status===404?'内容不存在或未授权':'温室数据读取失败',res.status);
    return options.binary ? {buffer:Buffer.from(await res.arrayBuffer()),mime:res.headers.get('content-type')} : res.json();
  }
  async function authorize(req,url) {
    if(!enabled) return;
    const path=url.pathname.replace(/^\/api\/v2/,'');
    if(/^\/auth\/(login|setup|logout)/.test(path)) fail('请在统一平台管理登录状态',403);
    const u=await userFor(req);
    if(!u) fail('请先登录统一平台',401);
    if(/^\/(users|roles|departments|greenhouse-grants|greenhouse-identities)/.test(path) && req.method!=='GET')
      fail('请在统一账号与权限页面配置',403);
    let cap='ai.chat';
    if(/^\/(models|rules|block-rules|jobs|legacy|datasets|training|events)/.test(path)) cap='ai.models';
    else if(/^\/reviews|^\/metrics/.test(path)) cap='ai.review';
    else if(/^\/(documents|entries|assets|asset-exports|imports|schemas|annotations|candidates|candidate-batches)/.test(path)) cap='ai.knowledge';
    else if(/^\/images/.test(path)) cap='ai.images';
    else if(/^\/greenhouse/.test(path)) cap='greenhouse.read';
    else if(path==='/users' || url.searchParams.get('scope')==='team') cap='ai.team';
    else if(/^\/auth\/status$|^\/roles$|^\/departments$|^\/capabilities$/.test(path)) return u;
    if(!u.unified_capabilities.includes(cap)) fail('账号未获该功能授权',403);
    return u;
  }
  return {enabled,userFor,revalidate,read,authorize};
}
