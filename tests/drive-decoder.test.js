import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import ts from "typescript";
import { decoderRange, localDecoder, serveDecoder } from "../src/decoder";

const origin = "https://harbackup.invalid/";
const ticket = origin + "media/00000000-0000-0000-0000-000000000001";
const signal = new AbortController().signal;
const block = 1024 * 1024;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function resourceReader() {
  const source = readFileSync("harmony/entry/src/main/ets/pages/Decoder.ets","utf8");
  const { outputText } = ts.transpileModule(source,{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
  });
  class Response {
    done = new Promise(resolve => { this.resolve = resolve; });
    setResponseIsReady(ready) { if (ready) this.resolve(); }
    setResponseCode(code) { this.code = code; }
    setResponseMimeType(type) { this.type = type; }
    setResponseData(data) { this.data = new Uint8Array(data); }
    setResponseHeader(headers) { this.headers = headers; }
    setReasonMessage() {}
  }
  const exports = {};
  runInNewContext(outputText,{exports,WebResourceResponse:Response});
  const read = vi.fn().mockResolvedValue(new Uint8Array([0,97,115,109]));
  const request = (path, options={}) => exports.decoderResource({
    getRequestUrl:() => origin + "decoder/" + path,
    isMainFrame:() => !!options.main,
    getRequestMethod:() => options.method ?? "GET",
    getRequestHeader:() => [{headerKey:"Origin",headerValue:options.origin ?? "null"}]
  },{resourceManager:{getRawFileContent:read}});
  return {read,request};
}

it("只允许本地页面读取封装的两个解码模块，缺失时结束响应",async () => {
  const {read,request} = resourceReader();
  for (const path of ["../index.html","other.wasm","core.wasm?v=1","core.wasm/"]) {
    expect(request(path)).toBeNull();
  }
  expect(request("core.wasm",{main:true})).toBeNull();
  expect(request("core.wasm",{method:"POST"})).toBeNull();
  expect(request("media.wasm",{origin:"https://example.org/"})).toBeNull();
  expect(read).not.toHaveBeenCalled();
  for (const name of ["core.wasm","media.wasm"]) {
    const res = request(name);
    await res.done;
    expect(read).toHaveBeenLastCalledWith("decoder/"+name);
    expect(res.code).toBe(200);
    expect(res.type).toBe("application/wasm");
    expect([...res.data]).toEqual([0,97,115,109]);
    expect(res.headers).toContainEqual({headerKey:"Access-Control-Allow-Origin",headerValue:"*"});
  }
  read.mockRejectedValueOnce(new Error());
  const missing = request("core.wasm");
  await missing.done;
  expect(missing.code).toBe(404);
  expect(missing.data).toHaveLength(0);
});

it("以本地 Blob 启动内联 worker，经独立消息端口读取原画并释放对象 URL", async () => {
  const blobs = [];
  vi.spyOn(URL,"createObjectURL").mockImplementation(blob => "blob:local/" + blobs.push(blob));
  const revoke = vi.spyOn(URL,"revokeObjectURL").mockImplementation(() => {});
  vi.stubGlobal("harDecoder",'self.sources=["__HAR_CORE_WASM__","__HAR_MEDIA_WASM__"]');
  const get = vi.fn(async url => url === ticket ? new Response(new Uint8Array([12,13]),{
    status:206,headers:{"Content-Range":"bytes 1-2/4"}
  }) : new Response(new Uint8Array([0,97,115,109])));
  vi.stubGlobal("fetch",get);
  const resources = await localDecoder(signal);
  expect(get.mock.calls.map(([url]) => url)).toEqual([origin+"decoder/core.wasm",origin+"decoder/media.wasm"]);
  expect(blobs.map(b => b.type)).toEqual(["application/wasm","application/wasm","text/javascript"]);
  expect(resources.workerURL).toBe("blob:local/3");
  const worker = new EventTarget();
  const self = {fetch:vi.fn(),postMessage(data,ports) {
    expect(data).toEqual({type:"decoder-range",range:"bytes=1-2"});
    worker.dispatchEvent(new MessageEvent("message",{data,ports}));
  }};
  runInNewContext(await blobs[2].text(),{self,MessageChannel,Response});
  expect(self.sources).toEqual(["blob:local/1","blob:local/2"]);
  serveDecoder({worker},ticket,signal);
  const request = {headers:{Range:"bytes=1-2"},signal};
  const res = await self.fetch(ticket,request);
  expect(res.headers.get("Content-Range")).toBe("bytes 1-2/4");
  expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([12,13]);
  await expect(self.fetch("https://cdn.baidupcs.com/video",request)).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(3);
  resources.release();
  expect(revoke.mock.calls.flat().sort()).toEqual(["blob:local/1","blob:local/2","blob:local/3"]);
});

it("将解码器的 2 MiB 读取拆为 1 MiB 请求，拼接前检查内容范围和长度",async () => {
  const size = 3 * block;
  const get = vi.fn(async (url,options) => {
    expect(url).toBe(ticket);
    expect(options).toMatchObject({signal,credentials:"omit",redirect:"error"});
    const [start,end] = options.headers.Range.slice(6).split("-").map(Number);
    expect(end-start+1).toBe(block);
    return new Response(new Uint8Array(block).fill(Math.floor(start/block)),{
      status:206,headers:{"Content-Range":"bytes "+start+"-"+end+"/"+size}
    });
  });
  vi.stubGlobal("fetch",get);
  const {buffer,range} = await decoderRange(ticket,"bytes=7-"+(2*block+6),signal);
  expect(range).toBe("bytes 7-"+(2*block+6)+"/"+size);
  expect(get).toHaveBeenCalledTimes(2);
  const joined = new Uint8Array(buffer);
  expect(joined).toHaveLength(2*block);
  expect(joined[block-1]).toBe(0);
  expect(joined[block]).toBe(1);
  for (const header of ["bytes 1-2/10","bytes 0-1/1","bytes 0-1/10"]) {
    get.mockResolvedValueOnce(new Response(new Uint8Array(1),{status:206,headers:{"Content-Range":header}}));
    await expect(decoderRange(ticket,"bytes=0-1",signal)).rejects.toThrow();
  }
});

it("拒绝无界、越限的解码请求和带凭据的直链",async () => {
  const get = vi.fn();
  vi.stubGlobal("fetch",get);
  for (const range of ["bytes=0-","bytes=2-1","bytes=0-"+(block*2),"bytes=0-1,2-3"]) {
    await expect(decoderRange(ticket,range,signal)).rejects.toThrow();
  }
  for (const url of [ticket+"?query",origin+"decoder/core.wasm","https://pan.baidu.com/video?access_token=mock"]) {
    await expect(decoderRange(url,"bytes=0-0",signal)).rejects.toThrow();
  }
  expect(get).not.toHaveBeenCalled();
});
