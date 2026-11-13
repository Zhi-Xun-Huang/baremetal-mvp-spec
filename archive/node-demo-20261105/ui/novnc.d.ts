// Minimal typing for the parts of noVNC (@novnc/novnc 1.7.0, core/rfb.js ESM)
// used by KvmPanel. The package ships no type declarations.
declare module '@novnc/novnc' {
  export interface RfbOptions { shared?: boolean; credentials?: Record<string, string>; repeaterID?: string; wsProtocols?: string[] }
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, urlOrChannel: string | WebSocket, options?: RfbOptions)
    viewOnly: boolean
    scaleViewport: boolean
    resizeSession: boolean
    clipViewport: boolean
    focusOnClick: boolean
    background: string
    disconnect(): void
    sendCtrlAltDel(): void
    sendKey(keysym: number, code: string | null, down?: boolean): void
    focus(options?: FocusOptions): void
    blur(): void
  }
}
