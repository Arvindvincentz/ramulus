import type { ComponentType } from "react";
import { useEffect } from "react";
import { useHostTree } from "../host.tsx";
import { lazyModule, type PreloadableComponent, recoverableLazy } from "../ui/lazy-chunk.tsx";
import type { SettingPageId as PageId } from "./registry.ts";
import type { NativeCliState } from "./use-native-cli-tools.ts";

let settingsCssPromise: Promise<unknown> | null = null;
export function preloadSettingsCss(): Promise<void> {
  if (!settingsCssPromise) {
    settingsCssPromise = Promise.all([import("../styles/settings-pages.css"), import("../styles/pages.css")]).catch(
      (err) => {
        settingsCssPromise = null;
        throw err;
      },
    );
  }
  return settingsCssPromise.then(
    () => undefined,
    () => undefined,
  );
}

// Load the shared page stylesheet alongside the selected page, including direct links.
// biome-ignore lint/suspicious/noExplicitAny: forward each settings page's concrete props to recoverableLazy
function settingsPage<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): PreloadableComponent<T> {
  return recoverableLazy(async () => {
    const [page] = await Promise.all([load(), preloadSettingsCss()]);
    return page;
  });
}

function settingsModule<M extends object>(load: () => Promise<M>) {
  return lazyModule(async () => {
    const [mod] = await Promise.all([load(), preloadSettingsCss()]);
    return mod;
  });
}

const AccountPage = settingsPage(() => import("./AccountPage.tsx").then((m) => ({ default: m.AccountPage })));
const preferencePages = settingsModule(() => import("./PreferencePages.tsx"));
const General = preferencePages.pick("General");
const Appearance = preferencePages.pick("Appearance");

const NotificationsPage = settingsPage(() =>
  import("./NotificationsPage.tsx").then((m) => ({ default: m.NotificationsPage })),
);
const DataPage = settingsPage(() => import("./DataPage.tsx").then((m) => ({ default: m.DataPage })));

const hostSettingsPages = settingsModule(() => import("./HostSettingsPages.tsx"));
const HostPage = hostSettingsPages.pick("HostPage");
const Peers = hostSettingsPages.pick("Peers");

const AgentsPage = settingsPage(() => import("./agents/AgentsPage.tsx").then((m) => ({ default: m.AgentsPage })));
const AccountsPage = settingsPage(() =>
  import("./accounts/AccountsPage.tsx").then((m) => ({ default: m.AccountsPage })),
);
const TypographyPage = settingsPage(() => import("./TypographyPage.tsx").then((m) => ({ default: m.TypographyPage })));
const VoiceSettingsPage = settingsPage(() =>
  import("./VoiceSettingsPage.tsx").then((m) => ({ default: m.VoiceSettingsPage })),
);
const EditorTerminalPage = settingsPage(() =>
  import("./EditorTerminalPage.tsx").then((m) => ({ default: m.EditorTerminalPage })),
);
const KeysPage = settingsPage(() => import("./KeysPage.tsx").then((m) => ({ default: m.KeysPage })));
const PermissionsPage = settingsPage(() =>
  import("./PermissionsPage.tsx").then((m) => ({ default: m.PermissionsPage })),
);
const UsagePage = settingsPage(() => import("./UsagePage.tsx").then((m) => ({ default: m.UsagePage })));
const NativeCliPage = settingsPage(() => import("./NativeCliPage.tsx").then((m) => ({ default: m.NativeCliPage })));
const SystemDoctorPage = settingsPage(() =>
  import("./SystemDoctorPage.tsx").then((m) => ({ default: m.SystemDoctorPage })),
);
const ComputerPage = settingsPage(() => import("./ComputerPage.tsx").then((m) => ({ default: m.ComputerPage })));
const SystemPermissionsPage = settingsPage(() =>
  import("./SystemPermissionsPage.tsx").then((m) => ({ default: m.SystemPermissionsPage })),
);
const AboutPage = settingsPage(() => import("./AboutPage.tsx").then((m) => ({ default: m.AboutPage })));

const PAGE_PRELOADERS: Record<PageId, () => Promise<void>> = {
  account: AccountPage.preload,
  general: preferencePages.preload,
  notifications: NotificationsPage.preload,
  appearance: preferencePages.preload,
  typography: TypographyPage.preload,
  editor: EditorTerminalPage.preload,
  keys: KeysPage.preload,
  agents: AgentsPage.preload,
  providers: AccountsPage.preload,
  permissions: PermissionsPage.preload,
  usage: UsagePage.preload,
  voice: VoiceSettingsPage.preload,
  computer: ComputerPage.preload,
  host: hostSettingsPages.preload,
  peers: hostSettingsPages.preload,
  systemPermissions: SystemPermissionsPage.preload,
  data: DataPage.preload,
  nativeCli: NativeCliPage.preload,
  system: SystemDoctorPage.preload,
  about: AboutPage.preload,
};

export function preloadSettingsPage(page: PageId): void {
  void PAGE_PRELOADERS[page]?.();
}

export function SettingsPage({
  onReady,
  page,
  hostKey,
  nativeCli,
  setHostKey,
  onNavigate,
  target,
  onConsumeTarget,
}: {
  onReady: (page: PageId) => void;
  page: PageId;
  hostKey: string;
  nativeCli: NativeCliState;
  setHostKey: (key: string) => void;
  onNavigate: (id: PageId, key?: string) => void;
  target?: string | undefined;
  onConsumeTarget?: () => void;
}) {
  useEffect(() => onReady(page), [onReady, page]);
  const hostScope = useHostTree((s) => {
    const source = s.hostSources?.find((row) => row.key === hostKey) ?? s.hostSources?.[0];
    return source?.reference ?? source?.key ?? hostKey;
  });
  switch (page) {
    case "account":
      return <AccountPage onNavigate={onNavigate} />;
    case "general":
      return <General />;
    case "notifications":
      return <NotificationsPage />;
    case "appearance":
      return <Appearance />;
    case "typography":
      return <TypographyPage />;
    case "editor":
      return <EditorTerminalPage />;
    case "keys":
      return <KeysPage />;
    case "agents":
      return (
        <AgentsPage
          hostKey={hostKey}
          setHostKey={setHostKey}
          onNavigateAccounts={(section) => onNavigate("providers", section)}
        />
      );
    case "providers":
      return (
        <AccountsPage
          key={hostScope}
          hostKey={hostKey}
          setHostKey={setHostKey}
          onNavigateAgents={() => onNavigate("agents")}
        />
      );
    case "permissions":
      return <PermissionsPage selectedHostKey={hostKey} />;
    case "usage":
      return <UsagePage key={hostScope} hostKey={hostKey} setHostKey={setHostKey} onNavigate={onNavigate} />;
    case "voice":
      return <VoiceSettingsPage hostKey={hostKey} setHostKey={setHostKey} onNavigate={onNavigate} />;
    case "computer":
      return <ComputerPage hostKey={hostKey} setHostKey={setHostKey} />;
    case "host":
      return <HostPage target={target} onConsumeTarget={onConsumeTarget} />;
    case "peers":
      return <Peers />;
    case "systemPermissions":
      return <SystemPermissionsPage target={target} onConsumeTarget={onConsumeTarget} />;
    case "data":
      return <DataPage />;
    case "nativeCli":
      return <NativeCliPage key={nativeCli.cacheKey} state={nativeCli} setHostKey={setHostKey} target={target} />;
    case "system":
      return <SystemDoctorPage hostKey={hostKey} setHostKey={setHostKey} onNavigate={onNavigate} />;
    case "about":
      return <AboutPage onNavigate={onNavigate} />;
  }
}
