import { Show, createMemo } from "solid-js";
import { Alert } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  chatState,
  continueActiveSession,
  retryTick,
} from "~/state/app-store";

interface BannerModel {
  variant: "destructive" | "warning" | "info";
  text: string;
  showContinue?: boolean;
}

export function ChatBanner() {
  const banner = createMemo<BannerModel | null>(() => {
    // Subscribe to 1s tick for live retry countdowns
    void retryTick();

    if (chatState.runFailure) {
      const rf = chatState.runFailure;
      const detail = rf.detail
        ? `${rf.reason}: ${rf.detail}`
        : `Turn ended (${rf.reason})`;
      return {
        variant: "destructive",
        text: detail,
        showContinue: chatState.canContinue,
      };
    }

    if (chatState.retry) {
      const r = chatState.retry;
      const secLeft = Math.max(0, Math.ceil((r.at - Date.now()) / 1000));
      const countdown = secLeft > 0 ? `in ${secLeft}s ` : "now ";
      const errText = r.error ? `: ${r.error}` : "";
      return {
        variant: "warning",
        text: `Retrying ${countdown}(attempt ${r.attempt})${errText}`,
      };
    }

    if (chatState.compacting) {
      const activeComp = chatState.compactions[0];
      let text = "Compacting conversation context…";
      if (activeComp?.retry) {
        const secLeft = Math.max(
          0,
          Math.ceil((activeComp.retry.at - Date.now()) / 1000),
        );
        const errText = activeComp.retry.error
          ? `: ${activeComp.retry.error}`
          : "";
        text = `Compaction retrying in ${secLeft}s (attempt ${activeComp.attempt})${errText}`;
      }
      return {
        variant: "info",
        text,
      };
    }

    if (chatState.statusMessage) {
      return {
        variant: "info",
        text: chatState.statusMessage,
      };
    }

    if (chatState.compactionFailure) {
      return {
        variant: "destructive",
        text: `Compaction failed: ${chatState.compactionFailure}`,
      };
    }

    return null;
  });

  return (
    <Show when={banner()}>
      {(info) => (
        <Alert
          variant={info().variant}
          class="mb-1.5 flex items-center justify-between gap-2 px-2.5 py-[7px]"
        >
          <span class="min-w-0 flex-1 break-words leading-snug">
            {info().text}
          </span>
          <Show when={info().showContinue}>
            <div class="inline-flex shrink-0 items-center gap-1.5">
              <Button
                type="button"
                variant="default"
                size="xs"
                onClick={() => void continueActiveSession()}
              >
                Continue
              </Button>
            </div>
          </Show>
        </Alert>
      )}
    </Show>
  );
}
