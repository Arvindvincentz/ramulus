export declare const toolVersions: { uv: string; rg: string };
export declare function npmNotices(output: string, packageDirs: readonly string[], verifyOnly?: boolean): void;
export declare function distributionNotices(
  target: "web" | "mobile" | "desktop" | "linux-source",
  output: string,
  verifyOnly?: boolean,
): void;
