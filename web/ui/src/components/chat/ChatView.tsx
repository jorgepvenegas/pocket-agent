import { ChatBanner } from "./ChatBanner";
import { ChatHeader } from "./ChatHeader";
import { Composer } from "./Composer";
import { ContextBar } from "./ContextBar";
import { MessageList } from "./MessageList";
import { QueueStrip } from "./QueueStrip";
import { SessionBar } from "./SessionBar";

export function ChatView() {
  return (
    <section
      class="flex h-full w-full flex-col overflow-hidden"
      aria-label="Chat"
    >
      <ChatHeader />
      <SessionBar />
      <ContextBar />
      <MessageList />
      <footer class="pb-safe shrink-0 border-t border-border bg-background/96 px-2.5 pt-2">
        <div class="pb-2.5">
          <ChatBanner />
          <QueueStrip />
          <Composer />
        </div>
      </footer>
    </section>
  );
}
