import {normalizeSummary, normalizeSeries, normalizePhoto, toPromptDigest, summaryFingerprint} from './greenhouse-contract.mjs';
import {signPhotoToken, verifyPhotoToken} from './greenhouse-access.mjs';
import {createTrace} from './ai-trace.mjs';

// 2026-12-24 阶段C：摘要拉取有界并发上限（1..8，默认4）。
// 无限 Promise.all 被明确禁止；串行 for-await N+1 是修复前的性能缺陷。
function summaryConcurrency(env={}) {
  const n = Number(env.GREENHOUSE_SUMMARY_CONCURRENCY);
  if (!Number.isFinite(n) || n < 1) return 4;
  return Math.min(8, Math.floor(n));
}

// 单次上游 identity.read 超时上限（毫秒）：默认 8000，可用 env 覆盖。
// 无超时会让批量接口挂起时整个列表请求永久等待，无法降级。
function identityTimeoutMs(env={}) {
  const n = Number(env.AI_GREENHOUSE_TIMEOUT_MS);
  if (!Number.isFinite(n) || n < 1) return 8000;
  return Math.min(60000, Math.floor(n));
}

// 超时包装：超时后清理定时器，且吞掉迟到拒绝避免 unhandledRejection。
function withTimeout(fn, ms, label) {
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(
      Error(`${label}超时（>${ms}ms）`), {status: 504, code: 'timeout'})), ms);
  });
  const work = Promise.resolve().then(fn);
  work.catch(() => {});
  return Promise.race([work, timedOut]).finally(() => clearTimeout(timer));
}

function newRequestId() {
  try { return crypto.randomUUID(); } catch { return 'req-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
}

// 有界并发执行器：同一时刻最多 limit 个在途任务，失败逐项收集不中断。
async function boundedMap(items, limit, worker) {
  const results = new Map();      // id -> value
  const errors = new Map();       // id -> Error
  let idx = 0, inflight = 0;
  return await new Promise((resolve) => {
    const pump = () => {
      while (inflight < limit && idx < items.length) {
        const it = items[idx++];
        inflight++;
        worker(it).then(
          (v) => { results.set(it.id, v); inflight--; pump(); },
          (e) => { errors.set(it.id, e); inflight--; pump(); });
      }
      if (inflight === 0) resolve({results, errors});
    };
    pump();
  });
}

export function createUnifiedGreenhouseReader({identity,env={}}) {
  const LIMIT = summaryConcurrency(env);
  const TIMEOUT_MS = identityTimeoutMs(env);
  // 所有 identity.read 调用统一走超时包装，避免任一上游端点挂起拖死请求。
  const readTimed = (u, path, label, opts) => withTimeout(
    () => opts ? identity.read(u, path, opts) : identity.read(u, path),
    TIMEOUT_MS, label);
  const reader={
    async status(){return {configured:true,live:true,state:'live',missing:[],
      note:'使用当前平台账号，数据和棚区权限由统一平台实时校验。',probe:{ok:true}};},
    async list(u,{withLatest=true}={}) {
      // 阶段C + R1-05：request_id + 身份/批量/回退分段计时 + 总耗时（服务端口径）
      const trace = createTrace();
      const request_id = trace.trace_id;
      const t0 = Date.now();
      const listSeg = trace.startSegment('list_identity');
      let data;
      try {
        data = await readTimed(u, '/platform/greenhouses', '棚列表读取');
        listSeg.done('ok');
      } catch (e) {
        listSeg.done(e?.code === 'timeout' ? 'timeout' : 'error', {error_code: e?.code || e?.status || 'error'});
        throw e; // 列表都拿不到：显式失败，绝不伪造空列表冒充"没有棚"
      }
      const list_ms = Date.now()-t0;
      const baseItems = data.items.map(i=>({...i}));

      if(!withLatest){
        // 兼容旧行为：轻量列表不请求任何摘要。
        const elapsed_ms = Date.now()-t0;
        return {items:baseItems,count:baseItems.length,live:true,blocked:null,
          meta:{request_id,mode:'light',list_ms,summary_ms:0,upstream_calls:1,
            degraded:[],rejected:[],concurrency:LIMIT,elapsed_ms,
            trace:trace.finish({total_ms:elapsed_ms})}};
      }

      const t1 = Date.now();
      // degraded = 最终仍失败的棚（回退成功后不算降级）；rejected = 身份越界或错挂（直接丢弃）
      const batchFailures = [];
      const fallbackErrors = [];
      const rejected = [];
      const summaries = new Map();

      // 1) 首选：平台批量摘要接口（单次上游调用，平台权限内逐棚鉴权）。
      // 退回补齐：逐项身份一致性检查（与单棚 summary 同等强度）——
      //   a) 返回项的 greenhouse_id 必须属于本次请求集合，多出的丢弃并记 rejected；
      //   b) 外层棚 ID 与摘要内 greenhouse_id 必须一致，不一致不得进 summaries，
      //      防止上游拼接错误把 A 棚数据挂到 B 棚名下进入分析。
      let usedBatch = false;
      const batchSeg = trace.startSegment('batch_summary');
      let batchCallCount = 0;
      try {
        const ids = baseItems.map(i=>encodeURIComponent(i.id)).join(',');
        const batch = await readTimed(u,'/platform/greenhouses/summaries?ids='+ids,'批量摘要读取');
        batchCallCount++;
        if (batch && Array.isArray(batch.items)) {
          usedBatch = true;
          const requested = new Set(baseItems.map(i=>String(i.id)));
          for (const entry of batch.items) {
            if (!entry || !entry.greenhouse_id) {
              rejected.push({greenhouse_id: (entry && entry.greenhouse_id) || '?',
                status: entry ? (entry.status || 502) : 502, detail: '批量返回缺棚区标识'});
              continue;
            }
            const gid = String(entry.greenhouse_id);
            if (!requested.has(gid)) {
              // 未请求的棚：直接丢弃，不进结果集（身份越界），也不计入降级
              rejected.push({greenhouse_id: gid, status: 502,
                detail: '批量返回了未请求的棚区（已丢弃）'});
              continue;
            }
            if (entry.status === 200 && entry.summary) {
              const raw = entry.summary;
              const innerId = String(raw.greenhouse_id || '');
              if (!innerId || innerId !== gid) {
                // 外层与内层身份不一致：等同单棚接口的『棚区数据不匹配』，拒绝该项
                rejected.push({greenhouse_id: gid, status: 502,
                  detail: '批量摘要身份不一致（外层棚ID与摘要内棚ID不符）'});
                continue;
              }
              summaries.set(gid, {
                ...normalizeSummary({...raw, greenhouse_name: raw.name}),
                source_note: raw.source_note,
                collection_invalid: raw.collection_invalid === true,
              });
            } else if (entry.greenhouse_id) {
              batchFailures.push({greenhouse_id: gid, status: entry.status || 502,
                detail: entry.detail || '批量摘要单项失败'});
            }
          }
        }
        batchSeg.done(usedBatch && (batchFailures.length || rejected.length) ? 'partial' : 'ok');
      } catch(e) {
        // 批量接口不可用/超时：回退逐棚有界并发，显式标注超时与错误码
        if (batchCallCount === 0) batchCallCount++;
        batchSeg.done(e?.code === 'timeout' ? 'timeout' : 'error',
          {error_code: e?.code || e?.status || 'error'});
      }

      // 2) 回退：批量不可用或存在缺项时，对缺项有界并发逐棚拉取。
      const missing = baseItems.filter(i=>!summaries.has(i.id));
      const fallbackSeg = trace.startSegment('fallback_summary', {calls: missing.length});
      if (missing.length) {
        const {results, errors} = await boundedMap(missing, LIMIT,
          async (it)=> await reader.summary(u, it.id));
        for (const [id, s] of results) summaries.set(id, s);
        for (const [id, e] of errors) fallbackErrors.push({greenhouse_id:id, status:(e&&e.status)||502,
          detail:(e&&e.message)||'摘要读取失败'});
      }
      fallbackSeg.done(
        !missing.length ? 'skipped' : fallbackErrors.length ? 'partial' : 'ok',
        {calls: missing.length});
      const summary_ms = Date.now()-t1;

      // 最终仍无摘要的棚才计入 degraded；回退已恢复的棚不误报降级。
      const degraded = baseItems.filter(i=>!summaries.has(i.id)).map(i => {
        const fe = fallbackErrors.find(x=>x.greenhouse_id===i.id);
        if (fe) return fe;
        const bf = batchFailures.find(x=>x.greenhouse_id===i.id);
        if (bf) return bf;
        return {greenhouse_id: i.id, status: 502, detail: '摘要读取失败'};
      });

      const items = baseItems.map(i => {
        const s = summaries.get(i.id);
        if (s) return {...i, summary: s, summary_status: 200};
        const d = degraded.find(x=>x.greenhouse_id===i.id);
        const rej = rejected.find(x=>x.greenhouse_id===i.id);
        // 单棚失败/身份拒绝不拖垮整列表：显式降级状态，绝不伪造空摘要为有效数据。
        return {...i, summary: null, summary_status: (d&&d.status)||(rej&&rej.status)||502,
          summary_error: [d&&d.detail, rej&&rej.detail].filter(Boolean).join('；')||'摘要读取失败'};
      });

      const degradedIds = [...new Set(degraded.map(d=>d.greenhouse_id))];
      const rejectedIds = [...new Set(rejected.map(d=>d.greenhouse_id))];
      const fallbackCalls = missing.length;
      const elapsed_ms = Date.now()-t0;
      const meta = {request_id, mode: usedBatch ? (fallbackCalls ? 'batch+fallback' : 'batch') : 'fallback',
        list_ms, summary_ms,
        // upstream_calls 口径：列表 1 次 + 批量摘要 1 次（若走批量）+ 回退逐棚 N 次
        upstream_calls: 1 + batchCallCount + fallbackCalls,
        degraded: degradedIds, rejected: rejectedIds,
        degraded_details: degraded, rejected_details: rejected,
        concurrency: LIMIT, elapsed_ms,
        trace: trace.finish({total_ms: elapsed_ms})};
      // 观测日志：仅计数与耗时，无凭据、无用户问题正文、无遥测值。
      try { console.log(JSON.stringify({event:'greenhouse_list', ...meta, items: items.length})); } catch {}
      return {items,count:items.length,live:true,blocked:null,meta};
    },
    async summary(u,id) {
      const d=await readTimed(u,'/platform/greenhouses/'+encodeURIComponent(id)+'/summary','单棚摘要读取');
      if(d.greenhouse_id!==id) throw Object.assign(Error('棚区数据不匹配'),{status:502});
      return {...normalizeSummary({...d,greenhouse_name:d.name}),source_note:d.source_note,
        collection_invalid:d.collection_invalid===true};
    },
    async series(u,id,metrics,range={}) {
      const q=new URLSearchParams({metrics,from:range.from||'',to:range.to||''});
      const d=await readTimed(u,'/platform/greenhouses/'+encodeURIComponent(id)+'/series?'+q,'历史序列读取');
      if(d.greenhouse_id!==id) throw Object.assign(Error('棚区数据不匹配'),{status:502});
      return normalizeSeries(d);
    },
    async alarms(u,id) {
      await reader.summary(u,id);
      return readTimed(u,'/alarms?greenhouse_id='+encodeURIComponent(id),'告警读取');
    },
    async photos(u,id,opts={}) {
      await reader.summary(u,id);
      const q=new URLSearchParams({greenhouse_id:id,page_size:String(Math.min(50,Number(opts.limit)||24))});
      const d=await readTimed(u,'/photo-catalog?'+q,'照片目录读取');
      const rows=d.items||[];
      return {items:rows.map(x=>normalizePhoto({...x,id:x.source+':'+x.id,greenhouse_id:id},
        {sign:({photoId,greenhouseId,size})=>signPhotoToken({photoId,greenhouseId,size,tenant:u.tenant},env)})),
        total:d.total??rows.length};
    },
    async photoFile(u,token) {
      const p=verifyPhotoToken(token,env);
      if(!p || p.tenant!==u.tenant) throw Object.assign(Error('照片链接无效'),{status:403});
      await reader.summary(u,p.greenhouseId);
      const [source,id]=p.photoId.split(':');
      if(!['camera','robot'].includes(source)||!id) throw Object.assign(Error('照片编号无效'),{status:400});
      const file=await readTimed(u,'/photo-catalog/'+source+'/'+encodeURIComponent(id)+'/'+
        (p.size==='full'?'original':'thumbnail'),'照片文件读取',{binary:true});
      return {...file,size:p.size};
    },
    async contextPreview(u,id) {
      const summary=await reader.summary(u,id);
      return {summary,digest:toPromptDigest(summary)+(summary.source_note?'\n数据范围说明：'+summary.source_note:''),fingerprint:summaryFingerprint(summary),
        previewed_at:new Date().toISOString(),will_send:['棚名','数据状态','采样时间','指标与单位'],
        will_not_send:['设备编号','凭据','原始报文','照片']};
    },
  };
  return reader;
}
