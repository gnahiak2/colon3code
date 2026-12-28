import type { PullRequestStack } from "@t3tools/contracts/pullRequest";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export function pullRequestStackView(
  query: {
    data: PullRequestStack | null;
    isSuccess: boolean;
    isPending: boolean;
    error: string | null;
  },
  saved: PullRequestStack | null,
  resolve: MessageResolver = mSource,
) {
  const data = query.isSuccess ? query.data : (query.data ?? saved);
  return {
    data,
    // A settled read: one still out may be showing an answer restored from the device.
    isFresh: query.isSuccess && !query.isPending,
    notice:
      data === null
        ? null
        : query.error
          ? resolve(msg("hmm, the stack data may be stale (we couldn’t refresh it) 3:"))
          : !query.isSuccess || query.isPending
            ? resolve(msg("refreshing the stack… showing saved data for now :3"))
            : null,
  };
}
