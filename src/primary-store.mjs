import { isPage } from './form-identity.mjs';

const settings=" SETTINGS max_threads=2,max_execution_time=15,max_result_rows=50000,max_result_bytes=67108864,result_overflow_mode='throw'";
const quote = value => {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid primary key');
  return "'"+value+"'";
};
const tuples=pages=>{
  if (!pages.length || pages.length>2000 || !pages.every(isPage)) throw new Error('Invalid primary pages');
  return '(source_pixel_id,pppid) IN ('+pages.map(p=>"(toUUID('"+p.source_pixel_id+"'),'"+p.pppid+"')").join(',')+')';
};
export const feeds = [
  ['rktad','identity'],['ip_form','identity_form'],['ip_form_return','identity_form_return'],
];
function position({us,id}) {
  if (!/^[0-9]{1,19}$/.test(us)) throw new Error('Invalid primary cursor');
  return "(fromUnixTimestamp64Micro("+us+",'UTC'),"+(id===''?"''":quote(id))+")";
}
const encode=rows=>rows.map(r=>JSON.stringify(r)).join('\n')+'\n';
export function primaryStore(db) {
  const select=sql=>db.select(sql+settings);
  const write=(table,rows)=>rows.length ? db.query('INSERT INTO pixel.identity_primary_'+table+
    '_v1 SETTINGS async_insert=0 FORMAT JSONEachRow',encode(rows)) : undefined;
  return {
    query:db.query,events:db.events,observations:db.observations,
    async progress() {
      const current=await select('SELECT state,version FROM pixel.identity_primary_progress_v1 FINAL');
      if (current.length===1) return {...JSON.parse(current[0].state),version:current[0].version};
      const [check]=await select('SELECT (SELECT count() FROM pixel.identity_primary_candidates_v1)'
        +'+(SELECT count() FROM pixel.identity_primary_history_v1)+(SELECT count() FROM pixel.identity_primary_changes_v1) AS n');
      if (current.length || Number(check.n)) throw new Error('Missing primary progress');
      return null;
    },
    save:({version,...state})=>write('progress',[{id:1,state:JSON.stringify(state),version}]),
    // Previous policy held verified splits. Once reconsidered, each row
    // receives a new reason and leaves this bounded migration query.
    held:()=>select("SELECT source_pixel_id,pppid,loader_ms FROM pixel.identity_primary_scores_v1 FINAL"
      +" WHERE reason IN ('conflict','browser_conflict') LIMIT 200"),
    async caps(){
      const rows=await select(feeds.map(([source,base])=>
        "SELECT source,toString(toUnixTimestamp64Micro(committed_emitted_at)) AS us,committed_source_result_id AS id FROM pixel."
        +base+"_change_commits_v1 FINAL WHERE source='"+source+"'").join(' UNION ALL '));
      const caps=Object.fromEntries(rows.map(row=>[row.source,{us:row.us,id:row.id}]));
      for (const [source] of feeds) position(caps[source]);
      return caps;
    },
    async changes([source,base],cursor,cap,start,limit) {
      const lo=position(cursor),hi=position(cap);
      const data=source==='rktad'?',status,profile_pid_all,canonical_sha256,confidence,toJSONString(payload) AS payload_json':'';
      return select("SELECT source,source_pixel_id,pppid,observed_at,loader_observed_at,source_result_id,result_version,"
        +" toString(toUnixTimestamp64Micro(emitted_at)) AS us"+data+" FROM pixel."+base+"_changes_v1 FINAL"
        +" WHERE source='"+source+"' AND emitted_at>=fromUnixTimestamp64Micro("+cursor.us+",'UTC')"
        +" AND emitted_at<=fromUnixTimestamp64Micro("+cap.us+",'UTC') AND (emitted_at,source_result_id)>"+lo
        +" AND (emitted_at,source_result_id)<="+hi+" AND ifNull(loader_observed_at,observed_at)>=fromUnixTimestamp64Milli("+start+",'UTC')"
        +" ORDER BY source,emitted_at,source_result_id LIMIT "+limit);
    },
    cache:rows=>write('candidates',rows.map(({source_pixel_id,pppid,source_result_id,payload_json,...rest})=>({
      source_pixel_id,pppid,source_result_id,version:rest.result_version,
      body:JSON.stringify({...rest,source_pixel_id,pppid,source_result_id,payload:JSON.parse(payload_json)})}))),
    async providers(pages){
      const rows=await select('SELECT body FROM pixel.identity_primary_candidates_v1 FINAL WHERE '+tuples(pages));
      return rows.map(r=>JSON.parse(r.body));
    },
    async decisions(pages,cap){
      const rows=await select(feeds.slice(1).map(([source,base])=>
        'SELECT source,source_pixel_id,pppid,source_result_id,toString(action) AS kind,canonical_sha256,observed_at,loader_observed_at,'
        +(source==='ip_form'?'preferred_source_result_id,profile_pid_all,':'NULL AS preferred_source_result_id,NULL AS profile_pid_all,')
        +'toJSONString(payload) AS data,emitted_at,result_version FROM pixel.'+base+'_results_v1 FINAL WHERE '+tuples(pages)).join(' UNION ALL '));
      return rows.map(({kind,data,...row})=>{
        if (BigInt(row.result_version)>BigInt(cap[row.source].us)) throw new Error('Uncommitted form change');
        return {...row,action:kind,payload:JSON.parse(data)};
      });
    },
    scopes:pages=>select('SELECT * FROM pixel.identity_primary_scopes_v1 FINAL WHERE '+tuples(pages)),
    bind:rows=>write('scopes',rows),
    history:scopes=>select('SELECT body FROM pixel.identity_primary_history_v1 FINAL WHERE scope_key IN ('
      +scopes.map(quote).join(',')+") AND notEmpty(body)"),
    record:rows=>write('history',rows),
    scores:pages=>select('SELECT * FROM pixel.identity_primary_scores_v1 FINAL WHERE '+tuples(pages)),
    score:rows=>write('scores',rows),
    current:ids=>select("SELECT source_result_id,source_pixel_id,pppid,source,status,canonical_sha256,profile_pid_all,"
      +"observed_at,loader_observed_at,confidence,toJSONString(payload) AS payload_json FROM pixel.identity_primary_results_v1 FINAL"
      +" PREWHERE source='rktad' AND source_result_id IN ("+ids.map(quote).join(',')+")"),
  };
}
