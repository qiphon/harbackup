import type { InputEvent } from "./inputChannel";

export const directions = { left: "左侧", right: "右侧", top: "上方", bottom: "下方" };
export type EdgeConfig = {
  side: keyof typeof directions;
  hold: "" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey";
  name: string;
  swap: boolean;
  reverse: boolean;
};
export type EdgeMessage = "ready" | "stop" | "closed" | "enter" | "alive" | InputEvent;
