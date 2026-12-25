const windowHasNativeBridge = () => "__TAURI_INTERNALS__" in window || String(import.meta.env.HARMONY) === "true";
import { invoke } from "@tauri-apps/api/core";
import catalog from "./diagnosticEvents.json";

export type Step = keyof typeof catalog.steps;
export type Reason = keyof typeof catalog.reasons;
type Details = { trace?: number; elapsedMs?: number; step?: Step; reason?: Reason; line?: number; column?: number };
export const owns = (group: object, key: string) => Object.prototype.hasOwnProperty.call(group, key);

// Match known error classes locally. Never forward the original exception,
// request, response, stack, URL, filename or input data to the log command.
export function reasonFor(error: unknown): Reason {
  try {
    if (error instanceof TypeError && !/fetch|network/i.test(error.message)) return "type";
    if (error instanceof ReferenceError) return "reference";
    if (error instanceof RangeError) return "range";
    const text = (typeof error === "string" ? error :
      error instanceof Error || error instanceof DOMException ? error.name + " " + error.message : "").slice(0, 1024);
    const http = /\bHTTP(?:\/\d(?:\.\d)?)?\s*[:：]?\s*([45]\d\d)\b/i.exec(text);
    if (http && owns(catalog.reasons, "http" + http[1])) return ("http" + http[1]) as Reason;
    if (/超时|timed?\s*out|ETIMEDOUT/i.test(text)) return "timeout";
    if (/取消|AbortError|cancelled/i.test(text)) return "cancel";
    if (/焦点|失焦|focus/i.test(text)) return "focus";
    if (/限流|频率|rate limit/i.test(text)) return "rate";
    if (/签名|校验|checksum|digest/i.test(text)) return "verify";
    if (/请在对方电脑上|仅允许键盘输入|请先(允许|开启)键盘共享/.test(text)) return "remoteControl";
    if (/请先停止当前|同时最多|服务不可用/.test(text)) return "busy";
    if (/需要 X11/.test(text)) return "unsupported";
    if (/对方拒绝|对端拒绝|被拒绝配对/.test(text)) return "refused";
    if (/配对码|尚未配对|先配对|重新配对/.test(text)) return "pair";
    if (/空间不足|磁盘已满|ENOSPC|QuotaExceeded/i.test(text)) return "space";
    if (/权限|辅助功能|录屏授权|NotAllowedError|permission|EACCES/i.test(text)) return "denied";
    if (/令牌|授权|登录|过期|认证/.test(text)) return "auth";
    if (/不支持|NotSupported/i.test(text)) return "unsupported";
    if (/共享已关闭|共享未开启|断开|断线|离线|disconnected/i.test(text)) return "offline";
    if (/网络|连接|附近设备发现|重连|中断|network|fetch|ECONN/i.test(text)) return "network";
    if (/屏幕尺寸|光标|指针|移入控制窗口/.test(text)) return "display";
    if (/找不到|未找到|不存在|ENOENT|NotFound/i.test(text)) return "missing";
    if (/解码|codec|decode/i.test(text)) return "decode";
    if (/无法保存|无法写入|无法读取文件|磁盘|存储|目录|empty read/.test(text)) return "storage";
    if (/繁忙|正在进行|并发|busy/i.test(text)) return "busy";
    if (/无效|格式|invalid|SyntaxError/i.test(text)) return "invalid";
  } catch { /* An exception may have throwing getters. */ }
  return "unknown";
}

export function record(event: string, state = "ok", details?: Details) {
  if (!windowHasNativeBridge() || !owns(catalog.states, state) ||
      !(owns(catalog.events, event) || owns(catalog.commands, event) || owns(catalog.monitors, event))) return;
  try {
    const data: Details = {};
    if (details?.step && owns(catalog.steps, details.step)) data.step = details.step;
    if (details?.reason && owns(catalog.reasons, details.reason)) data.reason = details.reason;
    for (const key of ["trace", "elapsedMs", "line", "column"] as const) {
      const n = details?.[key];
      if (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 0xffffffff) data[key] = n;
    }
    const args = Object.keys(data).length ? {event, state, details:data} : {event, state};
    void invoke("write_system_log", args).catch(() => {});
  } catch { /* Diagnostics must never interrupt the user operation. */ }
}

let sequence = Date.now() % 1_000_000_000;
export function beginTrace(event: string, step?: Step) {
  const trace = ++sequence;
  const started = performance.now();
  record(event, "start", { trace, step });
  return (state: keyof typeof catalog.states, stage = step, reason?: Reason) => {
    const elapsedMs = Math.round(performance.now() - started);
    record(event, state, { trace, elapsedMs, step:stage, reason });
  };
}

// Pollers and frame streams report the first failure, then at most once per
// minute until a successful call. Keys are bounded by the fixed vocabulary.
const failures = new Map<string, { last: number; active: boolean }>();
export function observe(event: string, step?: Step, reason?: Reason) {
  const key = step ? event + "/" + step : event;
  const entry = failures.get(key);
  if (!reason) {
    if (entry?.active) {
      entry.active = false;
      record(event, "recovered", { step });
    }
    return;
  }
  // Keep the cooldown even if successes and failures interleave across peers.
  const now = performance.now();
  if (entry && now - entry.last < 60_000) return;
  failures.set(key, { last: now, active: true });
  record(event, "error", { step, reason });
}

// A source can disappear before the next chunk even reaches native code.
export async function readChunk(file: File, offset: number, size: number, step: "web" | "peer") {
  try {
    const data = await file.slice(offset, offset + size).arrayBuffer();
    if (!data.byteLength) throw new Error("empty read");
    return data;
  } catch (error) {
    record("transfer_read", "error", { step, reason: reasonFor(error) });
    throw error;
  }
}
