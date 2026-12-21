import {
  type BinaryChannel,
  PeerRelayAdmissionTable,
  type PeerRelayDescriptor,
  PeerRelayPacketBridge,
  verifyPeerRelayDescriptor,
} from "@ramulus/relay-transport";

/** Server-side admission boundary for pairing two already-authenticated opaque Peer Relay legs. */
export class RelayPeerBridgeHub {
  private readonly admissions: PeerRelayAdmissionTable;
  private readonly targetHostPublicKey: string;

  constructor(targetHostPublicKey: string, admissions = new PeerRelayAdmissionTable()) {
    this.targetHostPublicKey = targetHostPublicKey;
    this.admissions = admissions;
  }

  async acceptPair(
    descriptor: PeerRelayDescriptor,
    source: BinaryChannel,
    target: BinaryChannel,
    now = Date.now(),
  ): Promise<PeerRelayPacketBridge | null> {
    if (!(await verifyPeerRelayDescriptor(descriptor, this.targetHostPublicKey, now))) return null;
    const admitted = this.admissions.consume(
      {
        bindingToken: descriptor.bindingToken,
        sourceDeviceKey: descriptor.sourceDeviceKey,
        targetHostId: descriptor.targetHostId,
        targetHostPublicKey: descriptor.targetHostPublicKey,
        grantId: descriptor.grantId,
        instanceId: descriptor.instanceId,
        dataEpoch: descriptor.dataEpoch,
        peerRelayId: descriptor.peerRelayId,
      },
      now,
    );
    if (!admitted) return null;
    return new PeerRelayPacketBridge(source, target, descriptor.bindingToken);
  }
}
