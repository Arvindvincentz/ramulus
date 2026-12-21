import {
  decodePeerRelayDatagram,
  encodePeerRelayDatagramData,
  encodePeerRelayDatagramHello,
  type PeerRelayDatagramRole,
  type PeerRelayDescriptor,
} from "@ramulus/core";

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

/** Client-side ordered opaque UDP/WebTransport Peer Relay adapter. */
export class PeerRelayDatagramChannel {
  private readonly socket: PeerRelayDatagramSocket;
  private readonly descriptor: PeerRelayDescriptor;
  private readonly role: PeerRelayDatagramRole;
  private readonly maxBufferedBytes: number;
  private readonly onReadyCallback: (() => void) | undefined;
  private readonly onPacketCallback: ((payload: Uint8Array<ArrayBuffer>) => void) | undefined;
  private readonly onProtocolError: ((error: Error) => void) | undefined;
  private nextSequence = 0;
  private expectedSequence = 0;
  private started = false;
  private ready = false;
  private closed = false;
  private readyWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  constructor(socket: PeerRelayDatagramSocket, options: PeerRelayDatagramChannelOptions) {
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
      (this.socket.readyState === undefined || this.socket.readyState === "open" || this.socket.readyState === 1)
    );
  }

  get isReady(): boolean {
    return this.isOpen && this.ready;
  }

  start(): boolean {
    if (!this.isOpen || this.started) return false;
    this.started = true;
    try {
      this.socket.send(encodePeerRelayDatagramHello(this.role, this.descriptor));
      return true;
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  async connect(signal?: AbortSignal, timeoutMs = 5_000): Promise<void> {
    if (!this.start() && !this.isReady) throw new Error("Peer Relay datagram channel is closed");
    if (this.isReady) return;
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new DOMException("Peer Relay datagram handshake timed out", "TimeoutError"));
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
    if (this.closed) return;
    this.closed = true;
    this.failWaiters(new Error("Peer Relay datagram channel closed"));
    this.socket.removeEventListener("message", this.onMessage);
    this.socket.removeEventListener("close", this.onClose);
    this.socket.removeEventListener("error", this.onError);
    this.socket.close();
  }

  private readonly onMessage = (event: Event) => {
    if (this.closed) return;
    const bytes = eventBytes(event);
    const message = bytes ? decodePeerRelayDatagram(bytes) : null;
    if (!message || message.kind === "hello" || message.flowId !== this.descriptor.bindingToken) {
      this.fail(new Error("Peer Relay datagram protocol mismatch"));
      return;
    }
    if (message.kind === "ack") {
      if (message.role !== this.role) {
        this.fail(new Error("Peer Relay datagram ack role mismatch"));
        return;
      }
      if (message.ready && !this.ready) {
        this.ready = true;
        this.onReadyCallback?.();
        const waiters = this.readyWaiters.splice(0);
        for (const waiter of waiters) waiter.resolve();
      }
      return;
    }
    if (message.kind !== "data" || message.role === this.role || message.sequence !== this.expectedSequence) {
      this.fail(new Error("Peer Relay datagram sequence mismatch"));
      return;
    }
    this.expectedSequence++;
    this.onPacketCallback?.(message.payload);
  };

  private readonly onClose = () => {
    this.closed = true;
    this.failWaiters(new Error("Peer Relay datagram channel closed"));
  };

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
