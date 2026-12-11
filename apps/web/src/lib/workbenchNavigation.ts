export function isStepNavigationKey(event: KeyboardEvent): boolean {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return false;
  const target = event.target instanceof Element ? event.target : null;
  return !(target as HTMLElement | null)?.isContentEditable && !target?.closest(
    "input, textarea, select, button, a, [role='button'], [role='tab'], [role='menuitem'], " +
    "[role='slider'], [role='dialog'], [aria-modal='true'], dialog"
  );
}
