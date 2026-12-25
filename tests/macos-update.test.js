import { execFileSync } from "node:child_process";
import { it } from "vitest";

it.skipIf(process.platform === "win32")("macOS validates, replaces and relaunches or restores the old bundle", () => {
  execFileSync("bash", ["tests/macos-update.sh"], { stdio: "pipe" });
}, 15000);
