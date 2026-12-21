import {readFileSync} from 'node:fs';
try {
 const scheduler=JSON.parse(readFileSync('/app/state/scheduler.json'));
 const worker=JSON.parse(readFileSync('/app/state/health.json'));
 const checkpoint=JSON.parse(readFileSync('/app/state/progress.json'));
 const now=Date.now();
 const jobs=['ingest','identity-enrich'];
 if(process.env.IDENTITY_FORM_INBOX) {
   const forms=JSON.parse(readFileSync('/app/state/form-health.json'));
   if(![forms.finished_ms,forms.through_ms,forms.completed_ms].every(ms=>Number.isSafeInteger(ms) && ms<=now && now-ms<20*60000)) process.exit(1);
   jobs.push('identity-forms');
   if(process.env.IDENTITY_FORM_RETURN_START) {
     const returns=JSON.parse(readFileSync('/app/state/form-return-health.json'));
     if(!Number.isSafeInteger(returns.finished_ms) || returns.finished_ms>now || now-returns.finished_ms>=20*60000) process.exit(1);
     jobs.push('identity-form-returns');
   }
 }
 const healthy=now-Date.parse(scheduler.heartbeat)<90000
   && now-Date.parse(checkpoint.completed_until)<20*60000
   && !['failed','error_results'].includes(worker.status)
   && jobs.every(name=>scheduler.jobs[name]?.exit_code===0 && now-Date.parse(scheduler.jobs[name].finished)<20*60000);
 process.exit(healthy?0:1);
} catch {process.exit(1);}
