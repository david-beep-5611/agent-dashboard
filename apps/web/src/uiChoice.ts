export type UiChoice = 'argo' | 'classic';

export function uiFromSearch(search: string): UiChoice {
  return new URLSearchParams(search).get('ui') === 'classic' ? 'classic' : 'argo';
}
