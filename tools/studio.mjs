import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';

export function studioBridge() {
  let busy=false;
  return {name:'beatmaker-local',apply:'serve',configureServer(server) {
    server.middlewares.use('/__studio',(req,res)=>{
      const fail=(code,msg)=>{res.statusCode=code;res.end(msg)};
      const host=req.headers.host;
      if(req.method!=='POST' || !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
         !/^(localhost|127\.0\.0\.1):\d+$/.test(host) || req.headers.origin!=='http://'+host ||
         req.headers['content-type']!=='application/json' || req.headers['x-beatmaker']!=='local') return fail(403,'Local studio only');
      if(busy)return fail(409,'The local host is busy. Retry after the current request.');
      const chunks=[];
      let size=0;
      req.on('data',chunk=>{size+=chunk.length;if(size<=90000000)chunks.push(chunk)});
      req.on('end',()=>{
        if(size>90000000)return fail(413,'Use a shorter section.');
        if(busy)return fail(409,'Host busy');
        busy=true;
        const local=resolve('tools/sep/venv/Scripts/python.exe');
        const worker=spawn(existsSync(local)?local:'python',['-I',resolve('tools/studio_host.py')],{windowsHide:true});
        const out=[];
        let err='',expired=false;
        const timer=setTimeout(()=>{expired=true;worker.kill()},540000);
        res.on('close',()=>{if(!res.writableEnded)worker.kill()});
        worker.on('error',e=>{err=e.message});
        worker.stderr.on('data',b=>{err=(err+b).slice(-650)});
        worker.stdin.on('error',()=>{});
        worker.stdout.on('data',b=>out.push(b));
        worker.on('close',code=>{
          clearTimeout(timer);busy=false;
          const data=Buffer.concat(out),marker='\nBEATMAKER_OUT\n',start=data.indexOf(marker);
          if(code!==0 || start<0)return fail(502,expired?'Host timed out. Check plugin dialogs.':err || 'The plugin closed unexpectedly.');
          const body=data.subarray(start+marker.length);
          res.setHeader('Content-Type',body.toString('ascii',0,4)==='RIFF'?'audio/wav':'application/json');
          res.end(body);
        });
        worker.stdin.end(Buffer.concat(chunks));
      });
    });
  }};
}
