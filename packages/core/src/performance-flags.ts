/** Independent rollout switches for the performance work packages in this Spec. */
export interface PerformanceFlags {
  /** Diagnostic metadata for the existing HostDirectory projection index. */
  clientProjectionIndex: boolean;
  /** Controls Client SSE publication batching. */
  clientFrameBatching: boolean;
  /** Controls hidden-pane derived work and external-store subscriptions. */
  inactivePaneDerivedWork: boolean;
  /** Diagnostic metadata for the existing Markdown hot-path caches. */
  markdownHotPathCache: boolean;
  /** Reserved for the local transport experiment. The product remains on HTTP/SSE while false. */
  desktopLocalEventTransport: boolean;
}

export const DEFAULT_PERFORMANCE_FLAGS: Readonly<PerformanceFlags> = Object.freeze({
  clientProjectionIndex: true,
  clientFrameBatching: true,
  inactivePaneDerivedWork: true,
  markdownHotPathCache: true,
  desktopLocalEventTransport: false,
});

export function resolvePerformanceFlags(overrides?: Partial<PerformanceFlags>): PerformanceFlags {
  return { ...DEFAULT_PERFORMANCE_FLAGS, ...overrides };
}
