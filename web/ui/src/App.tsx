import { Show, onCleanup, onMount } from "solid-js";
import { HomeView } from "~/components/HomeView";
import { ChatView } from "~/components/chat/ChatView";
import { ConfirmDialog } from "~/components/sheets/ConfirmDialog";
import { DiffSheet } from "~/components/sheets/DiffSheet";
import { ImageLightbox } from "~/components/sheets/ImageLightbox";
import { LogsSheet } from "~/components/sheets/LogsSheet";
import { NewSandboxSheet } from "~/components/sheets/NewSandboxSheet";
import { PortsSheet } from "~/components/sheets/PortsSheet";
import { ResetContextDialog } from "~/components/sheets/ResetContextDialog";
import { SandboxSettingsSheet } from "~/components/sheets/SandboxSettingsSheet";
import { SessionSettingsSheet } from "~/components/sheets/SessionSettingsSheet";
import { Toaster } from "~/components/ui/toast";
import { appState, initAppLifecycle } from "~/state/app-store";

export function App() {
  onMount(() => {
    const cleanup = initAppLifecycle();
    onCleanup(cleanup);
  });

  return (
    <div class="relative mx-auto flex h-dvh w-full max-w-[820px] flex-col overflow-hidden bg-background">
      <Show when={appState.view === "home"} fallback={<ChatView />}>
        <HomeView />
      </Show>

      <NewSandboxSheet />
      <PortsSheet />
      <DiffSheet />
      <LogsSheet />
      <SandboxSettingsSheet />
      <SessionSettingsSheet />
      <ResetContextDialog />
      <ConfirmDialog />
      <ImageLightbox />

      <Toaster />
    </div>
  );
}
