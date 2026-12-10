const HOSTS=["cdn.rktad.com", "fortnum.leadpipe.com"]; const OTHER="assets.rktad.com"; const ROUTE="/sync/resolve"; const BLOCKED="/a.js";
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createListener} from '../src/server.mjs';
test('deployment boundary rejects the other pixel before capture and preserves own hosts',async t=>{
 const logDir=await mkdtemp(path.join(os.tmpdir(),'pixel-scope-'));
 const listener=await createListener({logDir,logMaxBytes:1048576,maxBodyBytes:1048576,responseMode:'pixel',pixelGeoAllow:['US']});
 await new Promise(r=>listener.server.listen(0,'127.0.0.1',r));
 t.after(async()=>{await listener.close();await rm(logDir,{recursive:true});});
 const request=(host,route,method='GET')=>new Promise((resolve,reject)=>{
  const req=http.request({hostname:'127.0.0.1',port:listener.server.address().port,path:route,method,headers:{Host:host,'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36','CF-IPCountry':'US','X-Forwarded-Host':HOSTS[0]}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end();
 });
 for(const host of HOSTS) assert.equal(await request(host,ROUTE),200);
 assert.equal(await request(OTHER,'/id','POST'),404);
 assert.equal(await request(OTHER,ROUTE),404);
 assert.equal(await request(HOSTS[0],BLOCKED),404);
 await listener.writer.close();
 const lines=(await Promise.all((await readdir(logDir)).map(f=>readFile(path.join(logDir,f),'utf8')))).join('').trim().split('\n');
 assert.equal(lines.length,HOSTS.length);
 assert.ok(lines.every(s=>HOSTS.includes(JSON.parse(s).request.host)));
});
