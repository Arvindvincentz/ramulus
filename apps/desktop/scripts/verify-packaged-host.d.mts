export declare const RAMULUS_RUNTIME_SHIM_MARKER: "ramulus-managed-runtime-shim";

export interface NativeExecutableInfo {
  format: "macho" | "elf" | "pe" | "unknown";
  arches: string[];
}

export interface RuntimeShimDetection {
  isShim: boolean;
  isRamulusShim: boolean;
  reason: string | null;
}

export interface NativeBinaryValidation {
  ok: boolean;
  reason: string | null;
  info?: NativeExecutableInfo;
}

export interface VerifySelfContainedJsBundleOptions {
  label?: string | undefined;
  checkDynamicImports?: boolean | undefined;
  allowedExternals?: Iterable<string> | undefined;
  hint?: string | undefined;
}

export interface VerifyPackagedResourcesOptions {
  platform?: NodeJS.Platform | undefined;
  arch?: string | undefined;
  requireComputer?: boolean | undefined;
  requireRuntimes?: boolean | undefined;
  requireWeb?: boolean | undefined;
  requireCli?: boolean | undefined;
  requireSupervisor?: boolean | undefined;
  requireBuiltins?: boolean | undefined;
  allowScriptRuntimes?: boolean | undefined;
}

export declare function inspectNativeExecutable(filePath: string): NativeExecutableInfo;
export declare function detectRuntimeShim(filePath: string): RuntimeShimDetection;
export declare function isRelativeBundledAliasShim(filePath: string): boolean;
export declare function validateNativeBinaryForTarget(
  filePath: string,
  platform: NodeJS.Platform,
  arch?: string,
): NativeBinaryValidation;
export declare function verifySelfContainedJsBundle(
  targetPath: string,
  options?: VerifySelfContainedJsBundleOptions,
): void;
export declare function verifySelfContainedElectronEntries(appOutRoot: string): void;
export declare function verifyDesktopBuild(out: string): void;
export declare function verifyPackagedResources(resourcesDir: string, options?: VerifyPackagedResourcesOptions): void;
export declare function beforeBuild(context: { appDir: string }): false;
export default function verifyPackagedHost(context: {
  appOutDir: string;
  packager: { getResourcesDir(appOutDir: string): string; platform?: { nodeName?: NodeJS.Platform } };
  arch?: number | string;
}): void;
