export function parseEndpoint(address: string) {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}):([1-9]\d{0,4})$/.exec(address.trim());
  if (!match) throw "请输入对方显示的 IPv4 地址和端口。";
  const ip = match[1];
  const port = Number(match[2]);
  const octets = ip.split(".").map(Number);
  const [a,b] = octets;
  if (port > 65535 || octets.join(".") !== ip || octets.some(x => x > 255) ||
      !(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
        (a === 169 && b === 254))) throw "仅支持局域网 IPv4 地址和有效端口。";
  return { name: ip, ip, port };
}

export function parsePairCode(code: string) {
  const match = /^autobackup:\/\/pair\/v1\/([\d.:]+)\/([\da-f]{12})$/.exec(code.trim());
  if (!match) throw "请扫描 AutoBackup 的设备配对二维码。";
  return { device: parseEndpoint(match[1]), pin: match[2] };
}

export function manualEndpoint(value: string) {
  const address = value.trim();
  return parseEndpoint(address.includes(":") ? address : address + ":45873");
}
