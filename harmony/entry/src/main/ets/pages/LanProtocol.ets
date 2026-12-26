export interface LanArgs {
  op: string;
  id: string;
  ip: string;
  port: number;
  data: string;
  name: string;
  offset: number;
  temporary: boolean;
  until: number;
}
export interface LanEvent {
  kind: string;
  id: string;
  ip: string;
  data: string;
}
export interface LanJob {
  seq: number;
  op: string;
  id: string;
  ip: string;
  data: string;
  until: number;
}
export interface LanReply {
  seq: number;
  result: number;
  event?: LanEvent;
}

export function privateIp(ip: string): boolean {
  if (!/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|169\.254\.)/.test(ip)) return false;
  const parts = ip.split('.');
  return parts.length === 4 && parts.every((part: string) =>
    /^\d{1,3}$/.test(part) && Number(part).toString() === part && Number(part) < 256);
}
