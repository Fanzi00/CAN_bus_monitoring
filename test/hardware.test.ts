import { describe, expect, it } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { GcanTransport } from '../src/can/gcan';

const hardware = !!process.env.CAN_MONITOR_HW;

describe.skipIf(!hardware)('GCAN hardware smoke test', () => {
  it('opens and closes the real USBCAN adapter', async () => {
    const transport = new GcanTransport(
      {
        deviceType: 0,
        channel: 0,
        bitrate: 250000,
        nativeDir: path.join(os.tmpdir(), 'can-monitor-hw-test')
      },
      () => undefined
    );
    try {
      const info = await transport.open();
      expect(info.description).toContain('广成');
      expect(info.deviceType).toBeGreaterThan(0);
      console.log(info.description);
    } finally {
      await transport.close();
    }
  });
});
