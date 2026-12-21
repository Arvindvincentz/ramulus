import {
  decodePeerRelayDatagram,
  encodePeerRelayDatagramAnswer,
  encodePeerRelayDatagramData,
  encodePeerRelayDatagramHello,
  type PeerRelayDatagramRole,
  type PeerRelayDescriptor,
  PeerRelaySequenceWindow,
  peerRelayBindPayload,
  peerRelayChallengePayload,
  peerRelayClosePayload,
} from "@ramulus/core";
import { verifyPeerRelaySignature } from "./peer-relay.ts";

export interface PeerRelayDatagramSocket {
  readonly readyState?: number | string;
  readonly bufferedAmount?: number;
  send(bytes: Uint8Array<ArrayBuffer>): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: Event) => void): void;
  removeEventListener(type: "message" | "close" | "error", listener: (event: Event) => void): void;
  close(): void;
}

export interface PeerRelayDatagramChannelOptions {
  descriptor: PeerRelayDescriptor;
  role: PeerRelayDatagramRole;
  maxBufferedBytes?: number;
  /** Sign only the role-specific binding challenge with the existing Noise identity. */
  sign?: (bytes: Uint8Array<ArrayBuffer>) => Promise<Uint8Array> | Uint8Array;
  onClose?: () => void;
  onReady?: () => void;
  onPacket?: (payload: Uint8Array<ArrayBuffer>) => void;
  onProtocolError?: (error: Error) => void;
}

const DEFAULT_MAX_BUFFERED_BYTES = 512 * 1024;

function eventBytes(event: Event): Uint8Array<ArrayBuffer> | null {
  const data = "data" in event ? event.data : null;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data instanceof Uint8Array) return data as Uint8Array<ArrayBuffer>;
  return null;
}

/** Unordered opaque datagrams. The inner transport owns retransmission and ordering. */
export class PeerRelayDatagramChannel {
  private readonly socket: PeerRelayDatagramSocket;
  private readonly descriptor: PeerRelayDescriptor;
  private readonly role: PeerRelayDatagramRole;
  private readonly maxBufferedBytes: number;
  private readonly onReadyCallback: (() => void) | undefined;
  private readonly onPacketCallback: ((payload: Uint8Array<ArrayBuffer>) => void) | undefined;
  private readonly onProtocolError: ((error: Error) => void) | undefined;
  private nextSequence = 0;
  private readonly received = new PeerRelaySequenceWindow();
  private readonly sign: PeerRelayDatagramChannelOptions["sign"];
  private readonly onClosed: PeerRelayDatagramChannelOptions["onClose"];
  private retryTimer?: ReturnType<typeof setTimeout> | undefined;
  private expiryTimer?: ReturnType<typeof setTimeout> | undefined;
  private signing = false;
  private answered = false;
  private started = false;
  private ready = false;
  private closed = false;
  private readyWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  constructor(socket: PeerRelayDatagramSocket, options: PeerRelayDatagramChannelOptions) {
    this.sign = options.sign;
    this.onClosed = options.onClose;
    this.socket = socket;
    this.descriptor = options.descriptor;
    this.role = options.role;
    this.maxBufferedBytes = Math.max(1, options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES);
    this.onReadyCallback = options.onReady;
    this.onPacketCallback = options.onPacket;
    this.onProtocolError = options.onProtocolError;
    socket.addEventListener("message", this.onMessage);
    socket.addEventListener("close", this.onClose);
    socket.addEventListener("error", this.onError);
  }

  get isOpen(): boolean {
    return (
      !this.closed &&
      this.descriptor.expiresAt > Date.now() &&
      (this.socket.readyState === undefined || this.socket.readyState === "open" || this.socket.readyState === 1)
    );
  }

  get isReady(): boolean {
    return this.isOpen && this.ready;
  }

  start(): boolean {
    if (this.started || this.closed) return false;
    if (!this.isOpen || this.descriptor.transport !== "udp") {
      this.close();
      return false;
    }
    this.started = true;
    this.expiryTimer = setTimeout(() => this.close(), Math.min(0x7fff_ffff, this.descriptor.expiresAt - Date.now()));
    const hello = encodePeerRelayDatagramHello(this.role, this.descriptor);
    let delay = 150;
    const transmit = () => {
      if (!this.isOpen || this.ready) return;
      try {
        this.socket.send(hello);
        if (!this.ready && this.isOpen) this.retryTimer = setTimeout(transmit, delay);
        delay = Math.min(1000, delay * 2);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    };
    transmit();
    return this.isOpen;
  }

  async connect(signal?: AbortSignal, timeoutMs = 5_000): Promise<void> {
    signal?.throwIfAborted();
    if (!this.started) this.start();
    if (!this.isOpen) throw new Error("Peer Relay datagram channel is closed");
    if (this.isReady) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new DOMException("Peer Relay datagram handshake timed out", "TimeoutError"));
        this.close();
      }, timeoutMs);
      const waiter = {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (error: Error) => {
          cleanup();
          reject(error);
        },
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
        this.close();
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const index = this.readyWaiters.indexOf(waiter);
        if (index >= 0) this.readyWaiters.splice(index, 1);
      };
      this.readyWaiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  send(payload: Uint8Array<ArrayBuffer>): boolean {
    if (!this.isReady || payload.byteLength === 0) return false;
    if (this.nextSequence > 0xffff_ffff || payload.length > 65_507 - 60) return false;
    const wire = encodePeerRelayDatagramData(this.role, this.descriptor.bindingToken, this.nextSequence, payload);
    if ((this.socket.bufferedAmount ?? 0) + wire.byteLength > this.maxBufferedBytes) return false;
    try {
      this.socket.send(wire);
      this.nextSequence++;
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.finish(true);
  }

  private finish(local: boolean) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.expiryTimer);
    clearTimeout(this.retryTimer);
    this.failWaiters(new Error("Peer Relay datagram channel closed"));
    this.socket.removeEventListener("message", this.onMessage);
    this.socket.removeEventListener("close", this.onClose);
    this.socket.removeEventListener("error", this.onError);
    if (local) this.socket.close();
    this.onClosed?.();
  }

  private readonly onMessage = (event: Event) => {
    if (this.closed) return;
    const bytes = eventBytes(event);
    const message = bytes ? decodePeerRelayDatagram(bytes) : null;
    if (
      !this.started ||
      !this.isOpen ||
      !message ||
      message.kind === "hello" ||
      message.flowId !== this.descriptor.bindingToken ||
      message.role !== this.role
    )
      return;
    if (message.kind === "challenge" && !this.ready && !this.signing && this.sign) {
      this.signing = true;
      void this.answer(message.challenge, message.signature);
      return;
    }
    if (message.kind === "close") {
      const sender = this.role === "source" ? "target" : "source";
      const key = sender === "target" ? this.descriptor.targetHostPublicKey : this.descriptor.sourceDeviceKey;
      void verifyPeerRelaySignature(key, peerRelayClosePayload(this.descriptor, sender), message.signature).then(
        (valid) => {
          if (valid) this.close();
        },
      );
      return;
    }
    if (message.kind === "ack") {
      if (message.ready && !this.ready && (!this.sign || this.answered)) {
        clearTimeout(this.retryTimer);
        this.ready = true;
        this.onReadyCallback?.();
        const waiters = this.readyWaiters.splice(0);
        for (const waiter of waiters) waiter.resolve();
      }
      return;
    }
    if (this.ready && message.kind === "data" && this.received.accept(message.sequence)) {
      this.onPacketCallback?.(message.payload);
    }
  };

  private async answer(challenge: Uint8Array, relaySignature: Uint8Array) {
    try {
      if (
        !(await verifyPeerRelaySignature(
          this.descriptor.peerRelayPublicKey,
          peerRelayChallengePayload(this.descriptor, this.role, challenge),
          relaySignature,
        ))
      )
        return;
      if (!this.isOpen || this.ready) return;
      const signature = await this.sign?.(peerRelayBindPayload(this.descriptor, this.role, challenge));
      if (!signature || !this.isOpen || this.ready) return;
      this.answered = true;
      this.socket.send(encodePeerRelayDatagramAnswer(this.role, this.descriptor.bindingToken, signature));
    } catch {
      this.fail(new Error("Peer Relay binding failed"));
    } finally {
      this.signing = false;
    }
  }

  private readonly onClose = () => this.finish(false);

  private readonly onError = () => {
    this.fail(new Error("Peer Relay datagram channel error"));
  };

  private fail(error: Error): void {
    this.onProtocolError?.(error);
    this.failWaiters(error);
    this.close();
  }

  private failWaiters(error: Error): void {
    const waiters = this.readyWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(error);
  }
}
