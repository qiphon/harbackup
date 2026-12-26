// @vitest-environment jsdom
import { it, expect, vi, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import LanSharing from "../src/LanSharing.vue";
import CloudRestore from "../src/CloudRestore.vue";
import { invoke } from "../src/diagnostics";
vi.mock("../src/diagnostics",()=>({invoke:vi.fn()}));
const known = [{name:"Mac",ip:"192.168.1.5"}];
afterEach(()=>invoke.mockReset());
it("扫码已打开互传网页时不再解析为配对码或显示失败",async()=>{
  const state={enabled:true,scanner:true,devices:[],connections:[],clipboard:null}
  invoke.mockImplementation(async cmd=>cmd==="lan_scan_pair"?true:state)
  const view=mount(LanSharing)
  try {
    await flushPromises()
    await view.findAll("button").find(b=>b.text()==="扫码连接").trigger("click")
    await flushPromises()
    expect(invoke).toHaveBeenCalledWith("lan_scan_pair")
    expect(view.find('[role="alert"]').exists()).toBe(false)
    expect(view.find("#pair-code").exists()).toBe(false)
  } finally {view.unmount()}
})
it("finds a changed port, requires pairing and forgets only the history record", async()=>{
  const snapshot={enabled:true,known,devices:[{...known[0],port:51234}],connections:[],clipboard:null};
  invoke.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(undefined).mockResolvedValueOnce({...snapshot,known:[]});
  const view=mount(LanSharing);
  await flushPromises();
  expect(view.text()).toContain("已发现");
  expect(invoke).toHaveBeenCalledTimes(1);
  await view.findAll("button").find(b=>b.text()==="忘记").trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("forget_lan_device",{device:known[0]});
  expect(view.text()).not.toContain("曾连接的设备");
  expect(view.emitted("configurationChanged")).toHaveLength(1);
  view.unmount();
});
it.each([true,false])("restores configuration with or without device history (%s)", async present=>{
  invoke.mockResolvedValueOnce({files:[{name:"backup",config:true,id:"a",size:20}],has_more:false})
    .mockResolvedValueOnce(present?{lan_devices:known}:{lan_display_name:"PC"});
  const view=mount(CloudRestore,{props:{folder:"AutoBackup",connected:true}});
  for (const label of ["从百度网盘恢复","预览","确认恢复"]) {
    await view.findAll("button").find(b=>b.text()===label).trigger("click");
    await flushPromises();
  }
  if(present)expect(invoke).toHaveBeenCalledWith("restore_lan_devices",{devices:known});
  else expect(invoke).toHaveBeenCalledWith("restore_cloud_name",{name:"PC"});
  expect(view.text()).toContain("配置已恢复");
  view.unmount();
});

it("跨网段未收到广播时通过历史 IP 直接配对", async () => {
  const snapshot = {enabled:true, known, address:"10.2.0.3:45873", devices:[], connections:[], clipboard:null};
  invoke.mockImplementation(async cmd => cmd === "lan_sharing_status" ? snapshot : undefined);
  const view = mount(LanSharing);
  await flushPromises();
  await view.findAll("button").find(b => b.text() === "按 IP 连接").trigger("click");
  expect(view.get("#device-address").element.value).toBe(known[0].ip);
  expect(invoke).toHaveBeenCalledTimes(1);
  await view.get("#pair-code").setValue("abcdef012345");
  await view.get(".pairing").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("lan_sharing_connect", {
    device:{name:known[0].ip, ip:known[0].ip, port:45873}, pin:"abcdef012345"
  });
  view.unmount();
});

it("requests approval from history without entering a code", async () => {
  const target = {...known[0],port:51234};
  invoke.mockResolvedValue({enabled:true,known,devices:[target],connections:[]});
  const view = mount(LanSharing);
  await flushPromises();
  await view.get(".history button").trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("lan_sharing_connect",{device:target,pin:null});
  expect(view.find("#pair-code").exists()).toBe(false);
  await view.findAll(".history button")[1].trigger("click");
  expect(view.find("#pair-code").exists()).toBe(true);
  view.unmount();
});

it.each([true,false])("answers only the displayed request (%s)", async accept => {
  invoke.mockResolvedValue({enabled:true,devices:[],connections:[],invitation:{...known[0],id:"one"}});
  const view = mount(LanSharing);
  await flushPromises();
  expect(invoke).not.toHaveBeenCalledWith("lan_answer_pair",expect.anything());
  await view.get(".pairing").findAll("button")[Number(accept)].trigger("click");
  expect(invoke).toHaveBeenCalledWith("lan_answer_pair",{id:"one",accept});
  view.unmount();
});
