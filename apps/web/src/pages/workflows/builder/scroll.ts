/** React effects must return nothing, even when a browser's scrollTo returns a Promise. */
export function resetInspectorScroll(element: Pick<HTMLElement, 'scrollTo'> | null): void {
  element?.scrollTo({ top: 0 });
}
