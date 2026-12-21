import { createSocket } from "node:dgram";
import { once } from "node:events";
import { encodePeerRelayDatagramClose, peerRelayClosePayload } from "@ramulus/core";
import { PeerRelayDatagramChannel, type PeerRelayDatagramChannelOptions } from "./peer-relay-datagram.ts";

/** Node-only entry point. The caller verifies the descriptor and explicitly
 * authorizes the destination before opening a connected UDP socket. */
export async function connectPeerRelayUdp(
  options: PeerRelayDatagramChannelOptions & {
    signal: AbortSignal;
    sign: NonNullable<PeerRelayDatagramChannelOptions["sign"]>;
  },
): Promise<PeerRelayDatagramChannel> {
  const { descriptor, signal } = options;
  signal.throwIfAborted();
  const url = new URL(descriptor.endpoint);
  if (
    url.protocol !== "udp:" ||
    !url.hostname ||
    !Number(url.port) ||
    url.username ||
    url.password ||
    url.pathname ||
    url.search ||
    url.hash ||
    descriptor.transport !== "udp" ||
    descriptor.expiresAt <= Date.now()
  ) {
    throw new Error("Invalid Peer Relay UDP destination");
  }
  const socket = createSocket("udp4");
  const events = new EventTarget();
  let closed = false;
  let goodbye: Uint8Array<ArrayBuffer> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    if (goodbye && descriptor.expiresAt > Date.now()) {
      try {
        socket.send(goodbye, () => {});
      } catch {
        /* The lease also expires independently. */
      }
    }
    socket.close();
    events.dispatchEvent(new Event("close"));
  };
  socket.on("error", close);
  socket.on("message", (data) => {
    if (!closed && data.byteLength <= 2048) events.dispatchEvent(new MessageEvent("message", { data }));
  });
  signal.addEventListener("abort", close, { once: true });
  try {
    const connected = once(socket, "connect", { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    socket.connect(Number(url.port), url.hostname);
    await connected;
    signal.throwIfAborted();
    const channel = new PeerRelayDatagramChannel(
      {
        get bufferedAmount() {
          return socket.getSendQueueSize();
        },
        get readyState() {
          return closed ? 3 : 1;
        },
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        send(bytes) {
          if (bytes.byteLength > 2048) throw new RangeError("Peer Relay datagram exceeds the UDP pilot MTU");
          socket.send(bytes, (err) => {
            if (err) close();
          });
        },
        close,
      },
      options,
    );
    await channel.connect(signal);
    const signature = await options.sign(peerRelayClosePayload(descriptor, options.role));
    signal.throwIfAborted();
    goodbye = encodePeerRelayDatagramClose(options.role, descriptor.bindingToken, signature);
    return channel;
  } catch (error) {
    close();
    throw error;
  }
}
