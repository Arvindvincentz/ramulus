import { BROWSER_FRAME_LIMIT, encodeBrowserFrame } from "@ramulus/core";
import { BrowserFramePump } from "@ramulus/core/viewer-timing";
import { WebSocket } from "ws";
import type { BrowserScreencastFrame } from "./driver.ts";

// Every CDP event creates a fresh immutable frame shared by the page's subscribers.
// The packet lives only as long as that capture, never across session lookups.
const packets = new WeakMap<BrowserScreencastFrame, Uint8Array>();

function packetFor(frame: BrowserScreencastFrame): Uint8Array | null {
  const packet = frame.jpegPacket ?? packets.get(frame);
  if (packet) return packet;
  if (frame.dataBase64.length > Math.ceil(BROWSER_FRAME_LIMIT / 3) * 4) return null;
  const jpeg = frame.jpeg ?? Buffer.from(frame.dataBase64, "base64");
  if (!jpeg.length || jpeg.length > BROWSER_FRAME_LIMIT) return null;
  const bytes = encodeBrowserFrame(jpeg, frame.viewportWidth || frame.width, frame.viewportHeight || frame.height);
  packets.set(frame, bytes);
  return bytes;
}

/** Pace before conversion and framing. Resume on completion of the write that
 * crossed the high water mark, even when there is no further capture. */
export class BrowserSocketFrames extends BrowserFramePump<BrowserScreencastFrame> {
  constructor(ws: WebSocket) {
    super((frame) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      const packet = packetFor(frame);
      if (!packet) return true;
      let blocked = false;
      ws.send(packet, { binary: true }, (err) => {
        if (err) ws.terminate();
        else if (blocked) this.drain();
      });
      blocked = ws.bufferedAmount >= 512 * 1024;
      return !blocked;
    });
  }
}
