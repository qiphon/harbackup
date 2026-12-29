// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createCamera } from '../harmony/lan-camera.mjs'

const ip='192.168.1.20'
const address='rtsp://'+ip+':8554/live'
const device='http://'+ip+'/onvif/device_service'
const account={username:'viewer',password:'camera-fixture'}
const challenge='Digest realm="fixture", nonce="value", qop="auth"'
const encode=text=>Buffer.from(text).toString('base64')
const decode=data=>Buffer.from(data,'base64').toString()
const sdp='v=0\r\na=control:*\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n'+
  'a=fmtp:96 packetization-mode=1;sprop-parameter-sets=Z0LACtkEewEQAAADABAAAAMBSPEiZIA=,aMuDyyA=\r\n'+
  'a=control:trackID=1\r\n'

function packet(seq,timestamp,bytes,end=true,channel=0) {
  const data=Buffer.from([36,channel,0,12+bytes.length,128,96+(end?128:0),0,seq,0,0,0,0,0,0,0,1,...bytes])
  data.writeUInt32BE(timestamp,8)
  return data
}

function setup({base=address+'/',frames=[],auth=false,description=sdp}={}) {
  const queue=[],sent=[]
  const native=vi.fn(async(key,args)=>{
    if(key!=='camera') throw Error()
    const {op,data}=args
    if(op==='send') {
      const request=decode(data)
      sent.push(request)
      const seq=request.match(/CSeq: (\d+)/)[1]
      const method=request.split(' ')[0]
      const reject=auth && !request.includes('Authorization: Digest ')
      const body=method==='DESCRIBE'&&!reject?description:''
      const extra=reject?'WWW-Authenticate: '+challenge+'\r\n':
        method==='SETUP'?'Session: abc;timeout=60\r\nTransport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n':
        method==='DESCRIBE'?'Content-Base: '+base+'\r\n':''
      const header='RTSP/1.0 '+(reject?'401 Unauthorized':'200 OK')+'\r\nCSeq: '+seq+
        '\r\n'+extra+'Content-Length: '+body.length+'\r\n\r\n'
      const bytes=Buffer.concat([Buffer.from(header+body),...(method==='PLAY'?frames:[])])
      queue.push(bytes.subarray(0,2),bytes.subarray(2,bytes.length-1),bytes.subarray(-1))
    }
    if(op==='read') {
      if(!queue.length) throw Error('stream ended')
      return encode(queue.shift())
    }
    return true
  })
  return {native,sent,camera:createCamera(native)}
}

afterEach(()=>vi.useRealTimers())

it.each(['rtsp://192.168.1.20/live?password=unsafe','rtsp://192.168.01.13/live','rtsp://viewer:p@192.168.1.1/live','rtsp://8.8.8.8/live',
  'https://169.254.169.254/','rtsp://127.0.0.1/','http://other.local','http://192.168.1.1.evil.invalid/',
  'rtsp://192.168.1.3:65536/live','http://192.168.1.2:0/service','rtsp://192.168.1.1/live#token'])(
  'rejects camera address %s before any native operation', async address=>{
    const {camera,native}=setup()
    await expect(camera('camera_open',{address})).rejects.toContain('内网')
    expect(native).not.toHaveBeenCalled()
  })

it('accepts only matching ONVIF results from their advertised address and never connects on discovery',async()=>{
  const response=(host,id)=>'<Envelope xmlns:d="urn:d"><RelatesTo>'+id+'</RelatesTo><d:ProbeMatch>'+
    '<d:Types>dn:NetworkVideoTransmitter</d:Types><d:Scopes>onvif://www.onvif.org/name/Front%20Door</d:Scopes>'+
    '<d:XAddrs>http://'+host+'/onvif/device_service</d:XAddrs></d:ProbeMatch></Envelope>'
  const native=vi.fn(async(action,args)=>{
    if(action==='uuid') return 'uuid'
    return [{ip,text:'<!DOCTYPE x><x/>'},{ip,text:response(ip,args.id)},{ip,text:response(ip,args.id)},
      {ip:'10.0.0.1',text:response(ip,args.id)},{ip:'10.0.0.2',text:response('10.0.0.2','other')}]
  })
  const camera=createCamera(native)
  expect(await camera('camera_discover',{localIp:'192.168.1.4'})).toEqual([{name:'Front Door',address:device}])
  expect(native).toHaveBeenCalledTimes(2)
  expect(native).toHaveBeenCalledWith('camera',{op:'discover',ip:'192.168.1.4',id:'urn:uuid:uuid'})
})

it('pulls interleaved RTSP video over one TCP stream, includes AVC config and handles FU-A',async()=>{
  const frames=[
    packet(1,0,[1],true,1),packet(1,9000,[0x7c,0x85,1,2],false),
    packet(2,9000,[0x7c,0x45,3]),packet(3,18000,[0x61,4])
  ]
  const {camera,native,sent}=setup({frames,auth:true})
  const id=await camera('camera_open',{address,...account})
  const frame=Buffer.from(await camera('camera_frame',{id}))
  expect(sent[0]).not.toContain('Authorization')
  expect(sent[1]).toContain('Authorization: Digest username="viewer"')
  expect(sent[2]).toContain('SETUP '+address+'/trackID=1 RTSP/1.0')
  expect(sent[3]).toContain('Session: abc')
  expect(sent.join('')).not.toContain(account.password)
  expect(frame.subarray(9,9+frame[0]).toString()).toBe('avc1.42c00a')
  expect(frame.subarray(20,25)).toEqual(Buffer.from([0,0,0,1,0x67]))
  expect(frame.subarray(-8)).toEqual(Buffer.from([0,0,0,1,0x65,1,2,3]))
  const delta=Buffer.from(await camera('camera_frame',{id}))
  expect(delta[0]).toBe(0)
  expect(delta.readBigInt64LE(1)).toBe(100000n)
  expect(delta.subarray(9)).toEqual(Buffer.from([0,0,0,1,0x61,4]))
  await camera('camera_stop',{id})
  expect(native).toHaveBeenLastCalledWith('camera',{op:'stop',id})
  await expect(camera('camera_frame',{id})).rejects.toContain('停止')
})

it('authenticates SOAP, chooses AVC and rejects a different RTSP host without sending credentials',async()=>{
  const replies=[{status:401,challenge},
    {status:200,text:'<Media><XAddr>http://'+ip+'/media</XAddr></Media>'},
    {status:200,text:'<Profiles token="sub&amp;1"><VideoEncoderConfiguration><Encoding>H264</Encoding></VideoEncoderConfiguration></Profiles>'},
    {status:200,text:'<Uri>rtsp://192.168.1.21/live</Uri>'}]
  const native=vi.fn(async(_,args)=>args.op==='soap'?replies.shift():true)
  const camera=createCamera(native)
  const id=await camera('camera_open',{address:device,...account})
  await expect(camera('camera_frame',{id})).rejects.toContain('内网')
  const actions=native.mock.calls.map(([,args])=>args)
  expect(actions.map(a=>a.op)).toEqual(['begin','soap','soap','soap','soap','stop'])
  expect(actions[1].body).toContain('PasswordDigest')
  expect(actions[2].authorization).toContain('Digest username="viewer"')
  expect(actions[4].body).toContain('sub&amp;1')
  expect(JSON.stringify(actions)).not.toContain(account.password)
})

it('refuses cross-device RTSP Content-Base and malformed payloads',async()=>{
  for(const config of [{base:'rtsp://192.168.1.22/live'},{frames:[packet(1,0,[0x7c,0x45,1])]},
      {frames:[packet(1,0,[0x78,0,7,0x65])]}]) {
    const {camera,native}=setup(config)
    const id=await camera('camera_open',{address})
    await expect(camera('camera_frame',{id})).rejects.toBeTruthy()
    expect(native).toHaveBeenLastCalledWith('camera',{op:'stop',id})
  }
})

it('replaces the old session and closes an orphaned session automatically',async()=>{
  vi.useFakeTimers()
  const {camera,native}=setup()
  const first=await camera('camera_open',{address})
  const id=await camera('camera_open',{address})
  await camera('camera_stop',{id:first})
  expect(native).toHaveBeenCalledOnce()
  expect(native).toHaveBeenCalledWith('camera',{op:'stop',id:first})
  vi.advanceTimersByTime(4001)
  expect(native).toHaveBeenLastCalledWith('camera',{op:'stop',id})
})

it('includes HEVC parameters for devices that advertise an H.265-only stream',async()=>{
  const vps=encode([64,1,1]),pps=encode([68,1,1])
  const sps=encode([66,1,1,1,96,0,0,3,0,144,0,0,3,0,0,3,0,93])
  const description='m=video 0 RTP/AVP 96\r\na=rtpmap:96 H265/90000\r\n'+
    'a=fmtp:96 sprop-vps='+vps+';sprop-sps='+sps+';sprop-pps='+pps+'\r\n'
  const frames=[packet(1,0,[98,1,147,20],false),packet(2,0,[98,1,83,21])]
  const {camera}=setup({description,frames})
  const id=await camera('camera_open',{address})
  const frame=Buffer.from(await camera('camera_frame',{id}))
  expect(frame.subarray(9,9+frame[0]).toString()).toBe('hev1.1.6.L93.90')
  expect(frame.subarray(-8)).toEqual(Buffer.from([0,0,0,1,38,1,20,21]))
  await camera('camera_stop',{id})
})

it('negotiates a same-device ONVIF stream and stops reading when the user leaves',async()=>{
  const {camera,native}=setup({frames:[packet(1,9000,[0x65,1,2])]})
  const transport=native.getMockImplementation()
  const replies=[
    '<Media><XAddr>http://'+ip+'/media</XAddr></Media>',
    '<Profiles token="avc"><VideoEncoderConfiguration><Encoding>H264</Encoding></VideoEncoderConfiguration></Profiles>',
    '<Uri>'+address+'</Uri>']
  native.mockImplementation(async(key,args)=>args.op==='soap'?{status:200,text:replies.shift()}:transport(key,args))
  const id=await camera('camera_open',{address:device,...account})
  const frame=Buffer.from(await camera('camera_frame',{id}))
  expect(frame.subarray(-3)).toEqual(Buffer.from([0x65,1,2]))
  expect(native).toHaveBeenCalledWith('camera',{op:'connect',id,ip,port:8554})
  await camera('camera_stop',{id})
  await expect(camera('camera_frame',{id})).rejects.toContain('停止')
})
