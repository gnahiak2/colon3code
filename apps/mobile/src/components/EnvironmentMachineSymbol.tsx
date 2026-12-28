import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { msg, useMessages, type Msg } from "gt-react-native";

import { SymbolView, type AppSymbolName } from "./ui/AppSymbol";

export const ENVIRONMENT_MACHINE_SYMBOLS: typeof MACHINE_SYMBOLS &
  Record<EnvironmentMachineKind, AppSymbolName> = MACHINE_SYMBOLS;

const ENVIRONMENT_MACHINE_KIND_LABELS: Record<EnvironmentMachineKind, string | Msg> = {
  server: msg({ context: "machine type" })`server`,
  cloud: msg("cloud VM"),
  linux: msg("Linux/WSL"),
  desktop: msg({ context: "machine type" })`desktop`,
  laptop: msg("laptop"),
  "mac-mini": msg("mini PC"),
  "mac-studio": msg("workstation"),
};

export function EnvironmentMachineSymbol(props: {
  readonly kind: EnvironmentMachineKind;
  readonly size: number;
  readonly tintColorClassName: string;
}) {
  const m = useMessages();
  return (
    <SymbolView
      accessibilityLabel={m(ENVIRONMENT_MACHINE_KIND_LABELS[props.kind])}
      name={ENVIRONMENT_MACHINE_SYMBOLS[props.kind]}
      size={props.size}
      tintColorClassName={props.tintColorClassName}
      type="monochrome"
    />
  );
}
