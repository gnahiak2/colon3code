import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";

export const OmpProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
  },
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;
