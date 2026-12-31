import { sensor } from '@kit.SensorServiceKit';
import { webview } from '@kit.ArkWeb';

const DEG = 180 / Math.PI;
const STEP = 20000000;

// Keep readings inside the local controller. Only the calculated pointer
// displacement is later sent to the paired, authorized device.
export class AirMotion {
  private controller: webview.WebviewController;
  private running: boolean = false;
  private x: number = 0;
  private y: number = 0;
  private z: number = 0;
  private last: number = 0;
  private pending: boolean = false;

  constructor(controller: webview.WebviewController) {
    this.controller = controller;
  }

  private gravity = (value: sensor.AccelerometerResponse): void => {
    this.x = value.x;
    this.y = value.y;
    this.z = value.z;
  };

  private rotate = (value: sensor.GyroscopeResponse): void => {
    if (!this.running || this.pending) return;
    const now = Date.now();
    if (now - this.last < 12) return;
    const sample: number[] = [value.z * DEG, value.x * DEG, value.y * DEG,
      this.x, this.y, this.z, Math.min(100, now - this.last)];
    this.last = now;
    this.pending = true;
    this.controller.runJavaScript("window.dispatchEvent(new CustomEvent('harmony-motion',{detail:" +
      JSON.stringify(sample) + '}))').catch(() => { this.stop(); }).finally(() => { this.pending = false; });
  };

  start(): boolean {
    if (this.running) return true;
    this.running = true;
    this.last = Date.now();
    try {
      sensor.on(sensor.SensorId.GYROSCOPE, this.rotate, { interval: STEP });
      try { sensor.on(sensor.SensorId.ACCELEROMETER, this.gravity, { interval: STEP }); }
      catch { this.x = this.y = this.z = 0; }
      return true;
    } catch {
      this.stop();
      return false;
    }
  }

  stop(): boolean {
    if (!this.running) return true;
    this.running = false;
    try { sensor.off(sensor.SensorId.GYROSCOPE, this.rotate); } catch {}
    try { sensor.off(sensor.SensorId.ACCELEROMETER, this.gravity); } catch {}
    return true;
  }
}
