import {readFileSync} from 'node:fs';
try {
 const scheduler=JSON.parse(readFileSync('/app/state/scheduler.json'));
 const worker=JSON.parse(readFileSync('/app/state/health.json'));
 const checkpoint=JSON.parse(readFileSync('/app/state/progress.json'));
 const now=Date.now();
 const healthy=now-Date.parse(scheduler.heartbeat)<90000
   && now-Date.parse(checkpoint.completed_until)<20*60000
   && !['failed','error_results'].includes(worker.status)
   && ['ingest','identity-enrich'].every(name=>scheduler.jobs[name]?.exit_code===0 && now-Date.parse(scheduler.jobs[name].finished)<20*60000);
 process.exit(healthy?0:1);
} catch {process.exit(1);}
