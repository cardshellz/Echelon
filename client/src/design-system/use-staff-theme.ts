import { useLayoutEffect } from "react";

/**
 * The authenticated staff shell owns this document while mounted. Radix puts
 * dialogs under body, outside #root. Restore the previous scope on navigation,
 * including transitions to customer and vendor routes in the same document.
 */
export function useStaffTheme(): void {
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previous = root.dataset.echelonTheme;
    root.dataset.echelonTheme = "staff";
    return () => {
      if (previous === undefined) delete root.dataset.echelonTheme;
      else root.dataset.echelonTheme = previous;
    };
  }, []);
}
