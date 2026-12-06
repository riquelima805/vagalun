// Teste do analisador de denúncias (precisa de ffmpeg). Rodar: node sever/gateway/test/scanner.test.js
const path=require('path'),os=require('os'),fs=require('fs'),http=require('http'),assert=require('assert');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'vt-'));
process.env.GATEWAY_REPORTS_FILE=path.join(tmp,'reports.json');
process.env.GATEWAY_EVIDENCE_DIR=path.join(tmp,'ev');
process.env.GATEWAY_DATA_FILE=path.join(tmp,'gw.json');
const G=path.join(__dirname,'..')+path.sep;
const {execFileSync}=require('child_process');
execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','testsrc=duration=6:size=320x240:rate=10','-pix_fmt','yuv420p',path.join(tmp,'a.mp4')]);
execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','testsrc2=duration=4:size=320x240:rate=10','-pix_fmt','yuv420p',path.join(tmp,'b.mp4')]);
let providerMode='clean', providerCalls=0, framesSeen=0;
const files={ f1:path.join(tmp,'a.mp4'), f2:path.join(tmp,'a.mp4'), f3:path.join(tmp,'b.mp4'), f4:path.join(tmp,'b.mp4') };
const srv=http.createServer((req,res)=>{
  if(req.url.startsWith('/raw/')){ if(req.headers['x-admin-token']!=='tok'){res.writeHead(401);return res.end();}
    const id=decodeURIComponent(req.url.slice(5)); if(!files[id]){res.writeHead(404);return res.end();}
    res.writeHead(200,{'content-type':'video/mp4'}); return fs.createReadStream(files[id]).pipe(res);}
  if(req.url==='/provider'){ let b='';req.on('data',c=>b+=c);req.on('end',()=>{providerCalls++;
    if(providerMode==='down'){res.writeHead(503);return res.end();}
    framesSeen=JSON.parse(b).frames.length;
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(providerMode==='suspect'?{verdict:'suspect',score:0.9,model:'fake'}:providerMode==='match'?{verdict:'match',score:1,model:'fake-hash'}:{verdict:'clean',score:0.01,model:'fake'}));});return;}
  res.writeHead(404);res.end();});
srv.listen(0,async()=>{
  const port=srv.address().port; process.env.SCANNER_PROVIDER_URL=`http://127.0.0.1:${port}/provider`;
  const reports=require(G+'reports.js'), scanner=require(G+'scanner.js'), evidence=require(G+'evidence.js');
  const ctx={baseUrl:`http://127.0.0.1:${port}`,adminToken:'tok'};
  const sub=(f,r,ip)=>reports.submit({fileId:f,reason:r,ip,at:2});
  // 1 clean + 1 denúncia grave -> sem ação
  sub('f1','csam','1.1.1.1'); providerMode='clean';
  assert.equal(await scanner.scanOne('f1',ctx),'annotate'); assert(!reports.isBlocked('f1')); console.log('ok clean ->sem bloqueio, frames:',framesSeen);
  // 2 suspect + grave -> quarentena + evidência
  sub('f3','csam','2.2.2.2'); providerMode='suspect';
  assert.equal(await scanner.scanOne('f3',ctx),'quarantine'); assert(reports.isBlocked('f3')&&!reports.isDenied('f3'));
  assert(evidence.list('f3').length===1); console.log('ok suspect+grave -> quarentena + evidência');
  // 3 suspect SEM denúncia grave -> só anota
  sub('f4','scam','3.3.3.3'); assert.equal(await scanner.scanOne('f4',ctx),'annotate'); assert(!reports.isBlocked('f4')); console.log('ok suspect sem grave -> revisão');
  // 4 match -> deny permanente; cópia idêntica com outro fileId pega por hash SEM chamar provedor
  sub('f2','nonconsensual','4.4.4.4'); providerMode='match';
  // f2 tem os mesmos bytes de f1: primeiro marca f1 como confirmado
  sub('f1','csam','5.5.5.5'); providerMode='match'; reports._db().reports.filter(r=>r.fileId==='f1').forEach(r=>{r.ai=null;r.status='new'});
  reports.setScanState('f1',{attempts:0,nextTs:0});
  assert.equal(await scanner.scanOne('f1',ctx),'deny'); assert(reports.isDenied('f1'));
  const before=providerCalls; providerMode='clean';
  assert.equal(await scanner.scanOne('f2',ctx),'deny'); assert.equal(providerCalls,before); console.log('ok match -> lista permanente; cópia idêntica barrada por SHA-256 sem provedor');
  // 5 provedor fora + grave -> 3 falhas -> falha fechada
  files.f5=path.join(tmp,'b.mp4'); sub('f5','csam','6.6.6.6'); providerMode='down';
  for(let i=0;i<3;i++) assert.equal(await scanner.scanOne('f5',ctx),'error');
  assert(reports.isBlocked('f5')); console.log('ok provedor fora + grave -> quarentena (falha fechada)');
  // 6 pendingScan não reprocessa esgotados
  assert(!reports.pendingScan(3).includes('f5'));
  // evidência
  const ev=evidence.build('f3'); assert.equal(ev.mediaIncluded,false); assert(ev.reports[0].reporterIpHash && !JSON.stringify(ev).includes('2.2.2.2')); assert(ev.sha256);
  const f=evidence.list('f3')[0]; assert.equal((fs.statSync(path.join(tmp,'ev',f)).mode&0o777),0o600);
  console.log('ok evidência: sem IP em claro, sem mídia, sha256, arquivo 0600'); 
  assert(!fs.readdirSync(os.tmpdir()).some(n=>n.startsWith('vgl-scan-'))); console.log('ok temporários apagados');
  srv.close(); process.exit(0);
});
