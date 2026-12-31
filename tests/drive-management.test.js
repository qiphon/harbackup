// @vitest-environment jsdom
import { it, expect, vi, afterEach, afterAll } from "vitest";
import { mount, flushPromises, enableAutoUnmount } from "@vue/test-utils";
import Drive from "../src/Drive.vue";
import { invoke } from "../src/diagnostics";

vi.mock("../src/diagnostics", () => ({
  invoke: vi.fn(), record: vi.fn(), convertFileSrc: ticket => "drive://localhost/" + ticket
}));
enableAutoUnmount(afterEach);
const proto = HTMLDialogElement.prototype;
if (!proto.showModal) {
  proto.showModal = function () { this.open = true; };
  proto.close = function () { this.open = false; };
  afterAll(() => { delete proto.showModal; delete proto.close; });
}

const file = { name: "旅行 & 计划.v2.txt", id: "9007199254740993", folder: false };
const folder = { name: "资料", id: "12", folder: true };
const target = { name: "资料库", id: "13", folder: true };
const submit = 'dialog button[type="submit"]';

async function render(list = () => ({ items: [file, folder], more: false }), manage = vi.fn()) {
  invoke.mockReset().mockImplementation(async (cmd, args) => {
    if (cmd === "drive_list") {
      const { items, more } = list(args);
      return { items:items.map(item => ({...item, size:item.folder ? 0 : 20})), more };
    }
    if (cmd === "drive_manage") return manage(args.request);
    throw new Error("未预期的调用 " + cmd);
  });
  const view = mount(Drive, { attachTo: document.body });
  await flushPromises();
  return view;
}
async function click(view, selector) {
  await view.get(selector).trigger("click");
  await flushPromises();
}
async function choose(view, item, action) {
  await click(view, `[aria-label="更多操作 ${item.name}"]`);
  const button = view.findAll("dialog button").find(b => b.text().startsWith(action));
  expect(button, action).toBeDefined();
  await button.trigger("click");
  await flushPromises();
}

it("子目录新建文件夹拦截无效名称，成功后刷新当前目录", async () => {
  const contents = [];
  const v = await render(({directory}) => ({items: directory === "/" ? [folder] : contents, more: false}),
    () => { contents.push(target); });
  await click(v, "[data-entry]");
  await click(v, '[aria-label="新建文件夹"]');
  const name = v.get("dialog input");
  for (const invalid of ["", "  ", ".", "..", "a/b", "a\\b", "a?b"]) {
    await name.setValue(invalid);
    await click(v, submit);
  }
  expect(invoke).not.toHaveBeenCalledWith("drive_manage", expect.anything());
  await name.setValue(target.name);
  await click(v, submit);
  expect(invoke).toHaveBeenCalledWith("drive_manage", {request:{action:"mkdir", directory:"/资料", name:target.name}});
  expect(invoke).toHaveBeenLastCalledWith("drive_list", {directory:"/资料", offset:0});
  expect(v.get("[data-entry]").text()).toContain(target.name);
});

it("重命名保留扩展名和大编号，失败后可修改重试，等待时防止重复提交", async () => {
  let finish;
  const manage = vi.fn().mockRejectedValueOnce("已存在同名文件")
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const v = await render(undefined, manage);
  await choose(v, file, "重命名");
  const input = v.get("dialog input");
  const { value, selectionStart, selectionEnd } = input.element;
  expect(value).toBe(file.name);
  expect(value.slice(selectionStart, selectionEnd)).toBe("旅行 & 计划.v2");
  await click(v, submit);
  expect(manage).not.toHaveBeenCalled();
  await input.setValue("已有.txt");
  await click(v, submit);
  expect(v.get("dialog").text()).toContain("同名");
  await input.setValue("新名称.txt");
  await click(v, submit);
  expect(v.get(submit).element.matches(":disabled")).toBe(true);
  await click(v, submit);
  expect(manage).toHaveBeenCalledTimes(2);
  expect(manage).toHaveBeenLastCalledWith({action:"rename", directory:"/", ...file, newName:"新名称.txt"});
  finish();
  await flushPromises();
  expect(v.find("dialog[open]").exists()).toBe(false);
});

it("复制到同一目录可改副本名，跨目录默认保留原名", async () => {
  const manage = vi.fn();
  const v = await render(({directory}) => ({items:directory === "/" ? [file, folder] : [], more:false}), manage);
  await choose(v, file, "复制");
  expect(v.get("dialog input").element.value).toMatch(/副本.*\.txt$/);
  await v.get("dialog input").setValue("另存.txt");
  await click(v, submit);
  expect(manage).toHaveBeenCalledWith({action:"copy", directory:"/", ...file, destination:"/", newName:"另存.txt"});
  await choose(v, file, "复制");
  await click(v, '[aria-label="进入 资料"]');
  await click(v, submit);
  expect(manage).toHaveBeenLastCalledWith({action:"copy", directory:"/", ...file, destination:"/资料", newName:file.name});
});

it("移动目录不能选原位置或自身，翻页可选名称前缀相同的兄弟目录", async () => {
  const v = await render(({directory, offset}) => directory !== "/" ? {items:[], more:false} :
    offset ? {items:[target], more:false} : {items:[folder, file], more:true});
  await choose(v, folder, "移动");
  expect(v.get(submit).element.matches(":disabled")).toBe(true);
  expect(v.find('dialog [aria-label="进入 资料"]:enabled').exists()).toBe(false);
  expect(v.find(`dialog [aria-label="进入 ${file.name}"]`).exists()).toBe(false);
  await v.findAll("dialog button").find(b => b.text().includes("加载更多")).trigger("click");
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("drive_list", {directory:"/", offset:100});
  await click(v, '[aria-label="进入 资料库"]');
  await click(v, submit);
  expect(invoke).toHaveBeenCalledWith("drive_manage", {request:{action:"move", directory:"/", ...folder, destination:"/资料库"}});
  expect(invoke).toHaveBeenLastCalledWith("drive_list", {directory:"/", offset:0});
});

it("取消和系统返回关闭操作框，不更改原目录或提交", async () => {
  const v = await render(({directory}) => ({items: directory === "/" ? [file, folder] : [], more:false}));
  await choose(v, file, "移动");
  await click(v, '[aria-label="进入 资料"]');
  await v.findAll("dialog button").find(b => b.text() === "取消").trigger("click");
  await flushPromises();
  expect(v.get("[data-entry]").text()).toContain(file.name);
  await click(v, '[aria-label="新建文件夹"]');
  expect(v.vm.back()).toBe(true);
  await flushPromises();
  expect(v.find("dialog[open]").exists()).toBe(false);
  expect(v.vm.back()).toBe(false);
  expect(invoke).not.toHaveBeenCalledWith("drive_manage", expect.anything());
});

it("读取目标文件夹失败时保留来源并禁止错放，重试后可在目标目录新建文件夹并复制", async () => {
  let fail = true;
  const manage = vi.fn();
  const v = await render(({directory}) => {
    if (directory === "/") return {items: [file, folder], more: false};
    if (fail) throw new Error("目录无权访问");
    return {items: [], more: false};
  }, manage);
  await choose(v, file, "复制");
  await click(v, '[aria-label="进入 资料"]');
  expect(v.get('dialog [role="alert"]').text()).toContain("无权访问");
  await click(v, submit);
  expect(manage).not.toHaveBeenCalled();
  fail = false;
  await click(v, '[aria-label="进入 资料"]');
  await click(v, '[aria-label="在目标目录新建文件夹"]');
  await v.get("dialog input").setValue("2027");
  await click(v, submit);
  expect(manage).toHaveBeenCalledWith({ action:"mkdir", name:"2027", directory:"/资料" });
  expect(v.get("dialog").text()).toContain("/资料/2027");
  await click(v, submit);
  expect(manage).toHaveBeenLastCalledWith({action:"copy", directory:"/", ...file, destination:"/资料/2027", newName:file.name});
  await click(v, ".open-destination");
  expect(invoke).toHaveBeenLastCalledWith("drive_list", {directory:"/资料/2027",offset:0});
});

it("移动成功后即使源目录刷新失败也移除旧条目，提示刷新失败", async () => {
  let moved = false;
  const v = await render(({directory}) => {
    if (moved) throw new Error("网络异常");
    return {items:directory === "/" ? [file,folder] : [],more:false};
  }, () => { moved = true; });
  await choose(v, file, "移动");
  await click(v, '[aria-label="进入 资料"]');
  await click(v, submit);
  expect(v.find('[aria-label="更多操作 ' + file.name + '"]').exists()).toBe(false);
  expect(v.get(".listing [role=status]").text()).toMatch(/已移动.*刷新失败/);
});
