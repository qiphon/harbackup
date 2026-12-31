import formats from "./textFormats.json";

export function isDriveText(name: string) {
  const lower = name.trimEnd().toLowerCase();
  const dot = lower.lastIndexOf(".");
  return formats.names.includes(lower) || (dot >= 0 && formats.extensions.includes(lower.slice(dot + 1)));
}

export function decodeText(input: ArrayBuffer | number[]) {
  const bytes = new Uint8Array(input);
  const limit = 1024 * 1024;
  const truncated = bytes.length > limit;
  const data = bytes.subarray(0, limit);
  const encodings = data[0] === 255 && data[1] === 254 ? ["utf-16le"]
    : data[0] === 254 && data[1] === 255 ? ["utf-16be"] : ["utf-8", "gb18030"];
  for (const encoding of encodings) {
    try {
      // Keep incomplete code points at the end of a truncated range out of the preview.
      const text = new TextDecoder(encoding, {fatal: true}).decode(data, {stream: truncated});
      if (text.includes("\0")) break;
      return {text, encoding:encoding.toUpperCase(), truncated};
    } catch { /* Try the next encoding. */ }
  }
  throw "无法识别文本编码，可能是二进制文件，请下载后查看。";
}

// Only change whitespace. Re-serializing the parsed object would round long
// identifiers and discard duplicate keys in configuration and API responses.
export function formatJson(source: string) {
  if (source.length > 256 * 1024) return;
  try { JSON.parse(source); } catch { return; }
  const tokens = source.match(/"(?:\\.|[^"\\])*"|[^\s"{}\[\],:]+|[{}\[\],:]/g);
  if (!tokens) return;
  let depth = 0;
  let output = "";
  const line = () => "\n" + "  ".repeat(depth);
  for (let i = 0; i < tokens.length; i++) {
    const part = tokens[i];
    if (part === "{" || part === "[") {
      output += part;
      if (tokens[i+1] === "}" || tokens[i+1] === "]") output += tokens[++i];
      else {
        if (++depth > 64) return;
        output += line();
      }
    } else if (part === "}" || part === "]") {
      depth--;
      output += line() + part;
    } else if (part === ",") output += "," + line();
    else if (part === ":") output += ": ";
    else output += part;
    if (output.length > 1024 * 1024) return;
  }
  return output;
}
