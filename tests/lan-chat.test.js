// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import LanChat from "../src/LanChat.vue";
import { invoke } from "../src/diagnostics";
vi.mock("../src/diagnostics",()=>({invoke:vi.fn()}));
it("shows incoming text safely and keeps a failed draft for retry",async()=>{
  invoke.mockResolvedValueOnce([{mine:false,text:"<img>"}]).mockRejectedValueOnce("连接中断")
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce([{mine:true,text:"你好"}]);
  const view=mount(LanChat,{props:{link:"a",name:"Mac"}});
  await flushPromises();
  expect(view.get("[role=log]").text()).toContain("<img>");
  expect(view.find("img").exists()).toBe(false);
  await view.get("textarea").setValue("你好");
  await view.get("form").trigger("submit");
  await flushPromises();
  expect(view.get("textarea").element.value).toBe("你好");
  expect(view.get("[role=alert]").text()).toBe("连接中断");
  await view.get("form").trigger("submit");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("lan_send_message",{link:"a",text:"你好"});
  expect(view.get("textarea").element.value).toBe("");
  expect(view.get(".mine").text()).toContain("你好");
  view.unmount();
});

it("keeps drafts and sending available while history is collapsed", async () => {
  invoke.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce([{mine:true,text:"草稿"}]);
  const view = mount(LanChat,{attachTo:document.body,props:{link:"a",name:"Mac"}});
  try {
    await flushPromises();
    expect(view.text()).toContain("暂无消息");
    const toggle = view.get("button[aria-expanded]");
    const log = view.get("[role=log]");
    await view.get("textarea").setValue("草稿");
    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    expect(log.isVisible()).toBe(false);
    expect(view.get("textarea").element.value).toBe("草稿");
    await view.get("form").trigger("submit");
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith("lan_send_message",{link:"a",text:"草稿"});
    expect(log.isVisible()).toBe(false);
    expect(toggle.text()).not.toContain("新消息");
    await toggle.trigger("click");
    expect(log.isVisible()).toBe(true);
    expect(log.text()).toContain("草稿");
  } finally { view.unmount(); }
});

it("signals incoming messages at the 100 item limit and clears the badge when expanded", async () => {
  vi.useFakeTimers({toFake:["setInterval","clearInterval"]});
  const items = Array.from({length:100},(_,i)=>({mine:false,text:String(i)}));
  invoke.mockReset().mockResolvedValueOnce(items).mockResolvedValueOnce(items)
    .mockResolvedValue([...items.slice(1),{mine:false,text:"新内容"}]);
  const view = mount(LanChat,{attachTo:document.body,props:{link:"b",name:"PC"}});
  try {
    await flushPromises();
    const toggle = view.get("button[aria-expanded]");
    await toggle.trigger("click");
    await vi.advanceTimersByTimeAsync(1200);
    expect(toggle.text()).toContain("100");
    await vi.advanceTimersByTimeAsync(1200);
    expect(toggle.text()).toContain("新消息");
    await toggle.trigger("click");
    expect(toggle.text()).not.toContain("新消息");
    expect(view.get("[role=log]").text()).toContain("新内容");
  } finally { view.unmount(); vi.useRealTimers(); }
});
