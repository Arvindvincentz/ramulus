/** Independent rollout switches for the performance work packages in this Spec. */
export interface PerformanceFlags {
  clientProjectionIndex: boolean;
  clientFrameBatching: boolean;
  inactivePaneDerivedWork: boolean;
  markdownHotPathCache: boolean;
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
