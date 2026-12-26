import {normalizeSummary, normalizeSeries, normalizePhoto, toPromptDigest, summaryFingerprint} from './greenhouse-contract.mjs';
import {signPhotoToken, verifyPhotoToken} from './greenhouse-access.mjs';

export function createUnifiedGreenhouseReader({identity,env={}}) {
  const reader={
    async status(){return {configured:true,live:true,state:'live',missing:[],
      note:'使用当前平台账号，数据和棚区权限由统一平台实时校验。',probe:{ok:true}};},
    async list(u,{withLatest=true}={}) {
      const data=await identity.read(u,'/platform/greenhouses');
      const items=[];
      for(const item of data.items) items.push(withLatest?{...item,summary:await reader.summary(u,item.id)}:item);
      return {items,count:items.length,live:true,blocked:null};
    },
    async summary(u,id) {
      const d=await identity.read(u,'/platform/greenhouses/'+encodeURIComponent(id)+'/summary');
      if(d.greenhouse_id!==id) throw Object.assign(Error('棚区数据不匹配'),{status:502});
      return {...normalizeSummary({...d,greenhouse_name:d.name}),source_note:d.source_note,
        collection_invalid:d.collection_invalid};
    },
    async series(u,id,metrics,range={}) {
      const q=new URLSearchParams({metrics,from:range.from||'',to:range.to||''});
      const d=await identity.read(u,'/platform/greenhouses/'+encodeURIComponent(id)+'/series?'+q);
      if(d.greenhouse_id!==id) throw Object.assign(Error('棚区数据不匹配'),{status:502});
      return normalizeSeries(d);
    },
    async alarms(u,id) {
      await reader.summary(u,id);
      return identity.read(u,'/alarms?greenhouse_id='+encodeURIComponent(id));
    },
    async photos(u,id,opts={}) {
      await reader.summary(u,id);
      const q=new URLSearchParams({greenhouse_id:id,page_size:String(Math.min(50,Number(opts.limit)||24))});
      const d=await identity.read(u,'/photo-catalog?'+q);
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
      const file=await identity.read(u,'/photo-catalog/'+source+'/'+encodeURIComponent(id)+'/'+
        (p.size==='full'?'original':'thumbnail'),{binary:true});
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
