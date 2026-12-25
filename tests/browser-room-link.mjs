import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
const script=readFileSync(new URL('../crates/lan-transfer/src/room.html',import.meta.url),'utf8').split('<script>')[1].split('</script>')[0];
for(const [query,expected,status] of [['',null,200],['?code=bad',null,200],['?code=abcdef123456&code=abcdef123456',null,200],['?code=ABCDEF123456','abcdef123456',200],['?code=abcdef123456','abcdef123456',401]]){
 test('room link '+query+' '+status,async()=>{
  const nodes={},calls=[];
  const querySelector=s=>nodes[s]??={hidden:s==='main',elements:[{},{}],reset(){},replaceChildren(){},requestSubmit(){this.pending=this.onsubmit({preventDefault(){}})}};
  runInNewContext(script,{document:{querySelector},location:{search:query,pathname:'/'},URLSearchParams,AbortSignal,
   history:{replaceState:(_,title,path)=>calls.push(path)},clearTimeout,setTimeout:()=>0,
   fetch:async(path,options)=>{
    calls.push([path,options.headers['X-Room-Code']]);
    return {ok:status===200,status,json:async()=>[],text:async()=>'expired'};
   }});
  await nodes['#login'].pending;
  assert.deepEqual(calls,expected?['/',['/room/events',expected]]:query?['/']:[]);
  assert.equal(nodes.main.hidden,!expected||status===401);
 });
}

for(const direct of [true,false]) test('screen sharing with secure context '+direct,async()=>{
 const nodes={},calls=[];
 let stopped=false,download='';
 const track={stop(){stopped=true}};
 const stream={getTracks:()=>[track],getVideoTracks:()=>[track]};
 const querySelector=s=>nodes[s]??={elements:[{},{}],reset(){},replaceChildren(){},requestSubmit(){this.pending=this.onsubmit({preventDefault(){}})}};
 const createElement=()=>({play:async()=>{},videoWidth:640,videoHeight:480,getContext:()=>({drawImage(){}}),
   toDataURL:()=> 'data:image/jpeg;base64,/9j/AAAA',click(){download=this.download}});
 runInNewContext(script,{document:{querySelector,createElement},location:{search:'?code=abcdef123456',pathname:'/'},URLSearchParams,AbortSignal,
   history:{replaceState(){}},clearTimeout,setTimeout:()=>0,isSecureContext:direct,URL:{createObjectURL:()=>'blob:test'},
   navigator:{mediaDevices:{getDisplayMedia:async()=>stream}},fetch:async(path,opts)=>{
    calls.push([path,opts]);return {ok:true,json:async()=>path==='/room/events'?[]:'ticket',blob:async()=>({})};
   }});
 await nodes['#login'].pending;
 await nodes['#cast'].onclick();
 assert.equal(calls[1][1].headers['X-Room-Code'],'abcdef123456');
 if(!direct){assert.equal(download,'AutoBackup-Cast.html');return}
 assert.equal(calls[1][1].headers.Accept,'application/json');
 assert.equal(calls[2][1].body,'/9j/AAAA');
 assert.equal(calls[2][1].headers['X-Cast-Key'],'ticket');
 nodes['#endCast'].onclick();
 assert.equal(stopped,true);
 assert.equal(calls[3][1].body,'');
});

test('QR session survives refresh, receives files and clears on leave or expiry',async()=>{
 const saved=new Map(),code='abcdef123456';
 async function open(search,status=200){
  const nodes={},requests=[];
  let submitted;
  const createElement=()=>({append(...children){this.children=children},remove(){},submit(){submitted=this}});
  const querySelector=s=>nodes[s]??={hidden:true,elements:[{},{}],reset(){},replaceChildren(){this.row=null},
   prepend(row){this.row=row},requestSubmit(){this.pending=this.onsubmit({preventDefault(){}})}};
  runInNewContext(script,{document:{querySelector,createElement,body:createElement()},location:{search,pathname:'/'},URLSearchParams,AbortSignal,
   sessionStorage:{getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)},
   history:{replaceState(){}},clearTimeout,setTimeout:()=>0,fetch:async(path,opts)=>{
    requests.push(opts.headers['X-Room-Code']);
    return {ok:status===200,status,text:async()=>'expired',json:async()=>[{sender:'Phone',file:{id:'abc',name:'photo.jpg',bytes:42}}]};
   }});
  await nodes['#login'].pending;
  return {nodes,requests,download(){nodes['#inbox'].row.children[0].onclick();return submitted}};
 }
 await open('?code='+code);
 const session=await open('');
 assert.deepEqual(session.requests,[code]);
 assert.equal(session.nodes.main.hidden,false);
 const form=session.download();
 assert.equal(form.action,'/room/download/abc');
 assert.equal(form.method,'post');
 assert.equal(form.target,'_self');
 assert.equal(form.children[0].value,code);
 session.nodes['#leave'].onclick();
 assert.deepEqual((await open('')).requests,[]);
 await open('?code='+code);
 assert.equal((await open('',401)).nodes['#login'].hidden,false);
 assert.equal(saved.size,0);
});

test('downloaded page starts capture and opens relay in one click',async()=>{
 const helper=readFileSync(new URL('../crates/lan-transfer/src/cast.html',import.meta.url),'utf8').split('<script>')[1].split('</script>')[0];
 const nodes={},relay={postMessage:m=>sent.push(m)},sent=[];
 let message,opened;
 const track={stop(){}};
 const querySelector=s=>nodes[s]??={play:async()=>{},videoWidth:100,videoHeight:100,value:'1440',getContext:()=>({drawImage(){}}),toDataURL:()=> 'data:image/jpeg;base64,/9j/AAAA'};
 runInNewContext(helper,{document:{querySelector,createElement:querySelector},window:{isSecureContext:true,open:url=>{opened=url;return relay},
  addEventListener:(type,fn)=>{if(type==='message')message=fn}},clearTimeout,setTimeout:()=>0,
  navigator:{mediaDevices:{getDisplayMedia:async()=>({getVideoTracks:()=>[track],getTracks:()=>[track]})}}});
 await nodes['#share'].onclick();
 assert.equal(opened,'http://__HOST__/#cast-relay');
 message({source:relay,origin:'http://other',data:'ready'});
 assert.equal(sent.length,0);
 message({source:relay,origin:'http://__HOST__',data:'ready'});
 assert.equal(sent[0].jpeg,'/9j/AAAA');
});
