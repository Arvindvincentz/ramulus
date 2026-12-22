/**
 * Local STUN and UDP address translation for the peer bench. No external
 * sockets. Normal mappings filter by both source address and port. The
 * symmetric fixture maps each destination to a different external socket.
 */
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { once } from "node:events";
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";

const ip = "127.0.0.1";
type Mode = "normal" | "symmetric" | "mixed";
interface Endpoint {
  local: RemoteInfo;
  answering: boolean;
  policy: "restricted" | "open" | "dependent";
  ports: Map<number, Mapping>;
}
interface Mapping {
  socket: Socket;
  ready: boolean;
  owner: Endpoint;
  allowed: Set<number>;
}

export function localIceAddresses(browser: boolean) {
  // Chromium binds ICE sockets to local interfaces even for a loopback
  // STUN server. Keep every listener on loopback and only reply on this machine.
  const localAddresses = new Set([ip]);
  if (browser) {
    for (const entry of Object.values(networkInterfaces()).flat()) {
      if (entry?.family === "IPv4") localAddresses.add(entry.address);
    }
  }
  return localAddresses;
}

export async function localPeerNat(mode: Mode = "normal", answerStunDelayMs = 0, localAddresses = new Set([ip])) {
  const { Message, classes, methods, parseMessage } = createRequire(
    new URL("../apps/host/package.json", import.meta.url),
  )("werift");
  const stuns: Socket[] = [];
  const keyOf = (r: RemoteInfo) => `${r.address}:${r.port}`;
  const byLocal = new Map<string, Endpoint>();
  const sockets = new Set<Socket>();
  const translated = new Set<number>();
  let filtered = 0,
    forwarded = 0;
  let answering = false;
  let blocked = false;
  let closed = false;
  let schedule: (packet: Buffer, deliver: () => void) => void = (_, deliver) => deliver();
  const directions = new Set<number>();
  const reflexive = new Map<string, Set<number>>();
  let learned = 0;
  function mapping(owner: Endpoint, destination: number, ready: (external: number) => void) {
    const key = owner.policy === "dependent" ? destination : 0;
    const prior = owner.ports.get(key);
    if (prior) {
      if (prior.ready) ready(prior.socket.address().port);
      return;
    }
    if (closed || sockets.size >= 128) return;
    const socket = createSocket("udp4");
    sockets.add(socket);
    const leg: Mapping = { socket, owner, ready: false, allowed: new Set() };
    owner.ports.set(key, leg);
    socket.on("message", (data, from) => {
      if (closed || data.length > 2048 || byLocal.get(keyOf(owner.local)) !== owner) return;
      const src = byLocal.get(keyOf(from));
      if (!src || src === owner) return;
      const dst = leg.socket.address().port;
      mapping(src, dst, (external) => {
        const source = src.ports.get(src.policy === "dependent" ? dst : 0);
        if (!source?.ready || closed) return;
        source.allowed.add(dst);
        if (blocked || (owner.policy !== "open" && !leg.allowed.has(external))) {
          filtered++;
          return;
        }
        schedule(data, () => {
          if (closed || blocked || byLocal.get(keyOf(owner.local)) !== owner || byLocal.get(keyOf(src.local)) !== src)
            return;
          if (!translated.has(external)) learned++;
          source.socket.send(data, owner.local.port, owner.local.address);
          directions.add(external);
          forwarded++;
        });
      });
    });
    socket.bind(0, ip, () => {
      if (closed) return;
      leg.ready = true;
      ready(socket.address().port);
    });
  }
  for (let n = 0; n < (mode === "normal" ? 1 : 2); n++) {
    const stun = createSocket("udp4");
    stuns.push(stun);
    stun.on("message", (packet, local) => {
      if (closed || !localAddresses.has(local.address) || packet.length > 512 || packet.length < 20) return;
      const msg = parseMessage(packet);
      if (
        !msg ||
        msg.messageMethod !== methods.BINDING ||
        msg.messageClass !== classes.REQUEST ||
        msg.getAttributeValue("USERNAME")
      )
        return;
      const key = keyOf(local);
      let endpoint = byLocal.get(key);
      if (!endpoint) {
        if (byLocal.size >= 48) return;
        endpoint = {
          local,
          answering,
          policy: mode === "normal" ? "restricted" : mode === "mixed" && answering ? "open" : "dependent",
          ports: new Map(),
        };
        byLocal.set(key, endpoint);
      }
      const delayed = endpoint.answering && answerStunDelayMs > 0;
      mapping(endpoint, stun.address().port, (external) => {
        if (closed) return;
        translated.add(external);
        const ports = reflexive.get(key) ?? new Set<number>();
        ports.add(external);
        reflexive.set(key, ports);
        const response = new Message(methods.BINDING, classes.RESPONSE, msg.transactionId)
          .setAttribute("XOR-MAPPED-ADDRESS", [ip, external])
          .addFingerprint();
        const respond = () => {
          if (!closed) stun.send(response.bytes, local.port, local.address);
        };
        if (delayed) setTimeout(respond, answerStunDelayMs).unref();
        else respond();
      });
    });
    const listening = once(stun, "listening");
    stun.bind(0, ip);
    await listening;
  }
  function candidate(line: string) {
    const fields = line.trim().replace(/^a=/, "").split(/\s+/);
    return (
      fields[2]?.toLowerCase() === "udp" &&
      fields[4] === ip &&
      translated.has(Number(fields[5])) &&
      fields[7] === "srflx"
    );
  }
  function filter(data: { sdp?: string; candidates?: string[] }) {
    if (data.sdp)
      data.sdp = data.sdp
        .split(/\r?\n/)
        .filter((line) => !line.startsWith("a=candidate:") || candidate(line))
        .join("\r\n");
    if (data.candidates) data.candidates = data.candidates.filter(candidate);
    return data;
  }
  return {
    urls: stuns.map((stun) => `stun:${ip}:${stun.address().port}`),
    switchToNormal() {
      mode = "normal";
      byLocal.clear();
    },
    setDelivery(deliver: typeof schedule) {
      schedule = deliver;
    },
    setBlocked(value: boolean) {
      blocked = value;
    },
    stats: () => ({
      mappings: translated.size,
      directions: directions.size,
      filtered,
      forwarded,
      varied: [...reflexive.values()].filter((ports) => ports.size > 1).length,
      learned,
    }),
    async request(req: Request) {
      const data = filter(await req.json());
      if (data.sdp) answering = true;
      const headers = new Headers(req.headers);
      headers.delete("content-length");
      headers.set("accept-encoding", "identity");
      return new Request(req.url, { method: "POST", headers, body: JSON.stringify(data), signal: req.signal });
    },
    async response(res: Response) {
      answering = false;
      if (!res.ok) return res;
      return Response.json(filter(await res.json()));
    },
    close() {
      closed = true;
      for (const socket of [...stuns, ...sockets]) socket.close();
    },
  };
}
