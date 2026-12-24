import type { CSSProperties } from 'react';

export type DialogClosedBy = 'closerequest' | 'any' | 'none';

export interface AriaNotifyOptions {
  priority?: 'normal' | 'high';
}

declare global {
  interface Document {
    ariaNotify?: (announcement: string, options?: AriaNotifyOptions) => void;
  }

  interface HTMLDialogElement {
    closedBy?: DialogClosedBy;
    requestClose?: (returnValue?: string) => void;
  }
}

declare module 'react' {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  interface DialogHTMLAttributes<T> {
    closedby?: DialogClosedBy;
  }

  interface CSSPropertiesWithCustomVars extends CSSProperties {
    [key: `--${string}`]: string | number | undefined;
  }
}

export {};
