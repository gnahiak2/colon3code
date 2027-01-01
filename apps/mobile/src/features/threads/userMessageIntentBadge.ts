import type { resolveUserMessageDelivery } from "@t3tools/client-runtime/user-message";
import type { OrchestrationV2UserMessageInputIntent } from "@t3tools/contracts/orchestrationV2";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export interface UserMessageIntentBadgePresentation {
  readonly label: string | null;
  readonly problemLabel?: string;
  readonly accessibilityLabel: string;
}

export function resolveUserMessageIntentBadge(
  intent: OrchestrationV2UserMessageInputIntent | undefined,
  delivery: ReturnType<typeof resolveUserMessageDelivery>,
  resolve: MessageResolver = mSource,
): UserMessageIntentBadgePresentation | null {
  if (delivery === null) return null;
  const label = delivery.isSteer
    ? resolve(msg({ context: "badge, message sent into the running turn" })`steer`)
    : null;
  switch (delivery.state) {
    case "failed": {
      const notSent = resolve(msg("not sent"));
      return { label, problemLabel: notSent, accessibilityLabel: notSent };
    }
    case "cancelled":
      return {
        label,
        problemLabel: resolve(msg({ context: "steer status" })`cancelled`),
        accessibilityLabel: resolve(
          msg("Stopped before the agent confirmed reading this. It may not have been delivered."),
        ),
      };
    case "unread":
      return {
        label: resolve(msg("steer · waiting to be read")),
        accessibilityLabel: resolve(
          msg("steer waiting for the agent to read it after the running command finishes"),
        ),
      };
    case "delivered":
      return {
        label,
        accessibilityLabel: resolve(
          intent === "promoted_queued_to_steer"
            ? msg("originally queued, then promoted to steer the active turn")
            : msg("steered the active turn"),
        ),
      };
  }
}
