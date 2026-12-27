import type { WrappedTitle } from "@t3tools/shared/wrappedReport";
import { useGT } from "gt-react";

export function useWrappedTitle(title: WrappedTitle): string {
  const gt = useGT();
  switch (title) {
    case "airTrafficController":
      return gt`air traffic controller`;
    case "middleManager":
      return gt`middle manager`;
    case "absenteeBoss":
      return gt`absentee boss`;
    case "speedrunner":
      return gt`sprinter`;
    case "nightShift":
      return gt`night shift`;
    case "openingShift":
      return gt`opening shift`;
    case "weekendWarrior":
      return gt`weekend shift`;
    case "remoteWorker":
      return gt`remote worker`;
    case "freeAgent":
      return gt`free agent`;
    case "regular":
      return gt`regular`;
  }
}
