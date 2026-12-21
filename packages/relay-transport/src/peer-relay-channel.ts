import { decodePeerRelayPacket, encodePeerRelayPacket, type PeerRelayPacket } from "@ramulus/core";
import type { BinaryChannel } from "./channel.ts";

export interface PeerRelayPacketChannelOptions {
  flowId: string;
  onPacket?: (packet: PeerRelayPacket) => void;
  onProtocolError?: (error: Error) => void;
}

/** Binds the opaque Peer Relay envelope to any reliable ordered binary channel. */
export class PeerRelayPacketChannel {
  private readonly channel: BinaryChannel;
  private readonly flowId: string;
  private readonly onPacket: ((packet: PeerRelayPacket) => void) | undefined;
  private readonly onProtocolError: ((error: Error) => void) | undefined;
  private nextSequence = 0;
  private expectedSequence = 0;
  private closed = false;

  constructor(channel: BinaryChannel, options: PeerRelayPacketChannelOptions) {
    this.channel = channel;
    this.flowId = options.flowId;
    this.onPacket = options.onPacket;
    this.onProtocolError = options.onProtocolError;
    channel.addEventListener("message", this.onMessage);
    channel.addEventListener("close", this.onClose);
  }

  get isOpen(): boolean {
    return !this.closed && (this.channel.readyState === "open" || this.channel.readyState === 1);
  }

  send(payload: Uint8Array<ArrayBuffer>): boolean {
    if (!this.isOpen) return false;
    const packet: PeerRelayPacket = {
      version: 1,
      flowId: this.flowId,
      sequence: this.nextSequence++,
      payload,
    };
    this.channel.send(encodePeerRelayPacket(packet));
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.channel.removeEventListener("message", this.onMessage);
    this.channel.removeEventListener("close", this.onClose);
    this.channel.close();
  }

  private readonly onMessage = (event: Event) => {
    if (this.closed) return;
    const data = "data" in event ? event.data : null;
    if (!(data instanceof ArrayBuffer)) {
      this.fail(new Error("Peer Relay packet channel received a non-binary frame"));
      return;
    }
    const packet = decodePeerRelayPacket(new Uint8Array(data));
    if (!packet || packet.flowId !== this.flowId || packet.sequence !== this.expectedSequence) {
      this.fail(new Error("Peer Relay packet channel protocol mismatch"));
      return;
    }
    this.expectedSequence++;
    this.onPacket?.(packet);
  };

  private readonly onClose = () => {
    this.closed = true;
  };

  private fail(error: Error) {
    this.onProtocolError?.(error);
    this.close();
  }
}
