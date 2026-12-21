import { decodePeerRelayPacket, encodePeerRelayPacket, type PeerRelayPacket } from "@ramulus/core";
import type { BinaryChannel } from "./channel.ts";

export interface PeerRelayPacketChannelOptions {
  flowId: string;
  onPacket?: (packet: PeerRelayPacket) => void;
  onProtocolError?: (error: Error) => void;
  /** Refuse a packet before it enters an already congested channel. */
  maxBufferedBytes?: number;
  onClose?: () => void;
}

const DEFAULT_PEER_RELAY_BUFFER_BYTES = 512 * 1024;

export interface PeerRelayPacketBridgeOptions {
  onProtocolError?: (error: Error) => void;
  onClose?: () => void;
  maxBufferedBytes?: number;
}

/** Binds the opaque Peer Relay envelope to any reliable ordered binary channel. */
export class PeerRelayPacketChannel {
  private readonly channel: BinaryChannel;
  private readonly flowId: string;
  private readonly onPacket: ((packet: PeerRelayPacket) => void) | undefined;
  private readonly onProtocolError: ((error: Error) => void) | undefined;
  private readonly onClosed: (() => void) | undefined;
  private readonly maxBufferedBytes: number;
  private nextSequence = 0;
  private expectedSequence = 0;
  private closed = false;

  constructor(channel: BinaryChannel, options: PeerRelayPacketChannelOptions) {
    this.channel = channel;
    this.flowId = options.flowId;
    this.onPacket = options.onPacket;
    this.onProtocolError = options.onProtocolError;
    this.onClosed = options.onClose;
    this.maxBufferedBytes = Math.max(1, options.maxBufferedBytes ?? DEFAULT_PEER_RELAY_BUFFER_BYTES);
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
      sequence: this.nextSequence,
      payload,
    };
    const wire = encodePeerRelayPacket(packet);
    if (this.channel.bufferedAmount + wire.byteLength > this.maxBufferedBytes) return false;
    try {
      this.channel.send(wire);
      this.nextSequence++;
      return true;
    } catch {
      return false;
    }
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
    this.onClosed?.();
  };

  private fail(error: Error) {
    this.onProtocolError?.(error);
    this.close();
  }
}

/** Connects two admitted Peer Relay legs while keeping each leg's sequence space independent. */
export class PeerRelayPacketBridge {
  private readonly left: PeerRelayPacketChannel;
  private readonly right: PeerRelayPacketChannel;
  private readonly onProtocolError: ((error: Error) => void) | undefined;
  private readonly onClosed: (() => void) | undefined;
  private closed = false;

  constructor(
    left: BinaryChannel,
    right: BinaryChannel,
    flowId: string,
    options?: ((error: Error) => void) | PeerRelayPacketBridgeOptions,
  ) {
    const normalized = typeof options === "function" ? { onProtocolError: options } : (options ?? {});
    this.onProtocolError = normalized.onProtocolError;
    this.onClosed = normalized.onClose;
    const channelOptions = (onPacket: (packet: PeerRelayPacket) => void): PeerRelayPacketChannelOptions => ({
      flowId,
      onPacket,
      ...(normalized.maxBufferedBytes === undefined ? {} : { maxBufferedBytes: normalized.maxBufferedBytes }),
      ...(this.onProtocolError ? { onProtocolError: this.onProtocolError } : {}),
      onClose: () => this.close(),
    });
    this.left = new PeerRelayPacketChannel(
      left,
      channelOptions((packet) => {
        if (!this.right.send(packet.payload)) this.fail(new Error("Peer Relay target channel backpressure"));
      }),
    );
    this.right = new PeerRelayPacketChannel(
      right,
      channelOptions((packet) => {
        if (!this.left.send(packet.payload)) this.fail(new Error("Peer Relay source channel backpressure"));
      }),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.left.close();
    this.right.close();
    this.onClosed?.();
  }

  private fail(error: Error): void {
    this.onProtocolError?.(error);
    this.close();
  }
}
