// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { invoke } from "@tauri-apps/api/core";
import LanSharing from "../src/LanSharing.vue";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
const phone = { name: "手机", ip: "192.168.1.3", port: 45873 };
const other = { ...phone, ip: "192.168.1.4" };
const known = { name: phone.name, ip: phone.ip };
let view, state;
beforeEach(() => {
  state = { enabled:true, name:"Mac", connections:[], clipboard:null, known:[known], devices:[phone,other] };
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "lan_sharing_status") return structuredClone(state);
    if (cmd === "disable_auto_pair") state.auto_paired = [];
    if (cmd === "lan_sharing_connect" && args.autoPair) {
      state.auto_paired = [{...args.device}];
      return true;
    }
  });
});
afterEach(() => { view?.unmount(); invoke.mockReset(); });
async function render() {
  view = mount(LanSharing);
  await flushPromises();
}
async function click(row, text) {
  await row.findAll("button").find(b => b.text() === text).trigger("click");
  await flushPromises();
}

it("defaults to one-time pairing, shares intent across rows but not other same-name devices", async () => {
  await render();
  const [first, second] = view.findAll(".nearby-devices li");
  const history = view.get(".history li");
  const checkbox = row => row.get('input[type="checkbox"]');
  expect(checkbox(history).element.checked).toBe(false);
  await checkbox(first).setValue(true);
  expect(checkbox(history).element.checked).toBe(true);
  expect(checkbox(second).element.checked).toBe(false);
  expect(invoke.mock.calls.some(([name]) => name === "lan_sharing_connect")).toBe(false);
  await click(second, "配对");
  expect(invoke).toHaveBeenCalledWith("lan_sharing_connect", {device:other, pin:null});
  await click(history, "配对");
  expect(invoke).toHaveBeenCalledWith("lan_sharing_connect", {device:phone, pin:null, autoPair:true});
  expect(view.text()).toContain("已开启自动配对");
  expect(checkbox(first).element.checked).toBe(true);
  expect(view.get(".history").text()).toContain("配对码");
});

it.each([["仅本次",true,false],["同意并自动配对",true,true],["拒绝",false,false]])(
  "explicitly handles the receiver's %s decision", async (label, accept, auto) => {
    state.invitation = {...known, id:"abc", auto_pair:true};
    await render();
    await click(view.get(".pairing"), label);
    expect(invoke).toHaveBeenCalledWith("lan_answer_pair", {id:"abc",accept,...(auto ? {autoPair:true}:{})});
  }
);

it("revokes a saved device while sharing is offline without disconnecting or changing the backup list", async () => {
  Object.assign(state, { enabled:false, devices:[], auto_paired:[phone] });
  await render();
  const input = view.get('.history input[type="checkbox"]');
  expect(input.element.checked).toBe(true);
  await input.setValue(false);
  await flushPromises();
  expect(invoke).toHaveBeenCalledWith("disable_auto_pair", {device:known});
  expect(view.find('.history input[type="checkbox"]').exists()).toBe(false);
  expect(view.text()).toContain("忘记");
  expect(view.emitted("configurationChanged")).toBeUndefined();
});
