import { useCallback, useReducer } from 'react';

export type DialogAction = 'open' | 'close';

export function dialogReducer(_state: boolean, action: DialogAction): boolean {
  return action === 'open';
}

export function useDialogState(initialOpen = false): readonly [boolean, () => void, () => void] {
  const [open, dispatch] = useReducer(dialogReducer, initialOpen);
  const openDialog = useCallback(() => dispatch('open'), []);
  const closeDialog = useCallback(() => dispatch('close'), []);
  return [open, openDialog, closeDialog] as const;
}
