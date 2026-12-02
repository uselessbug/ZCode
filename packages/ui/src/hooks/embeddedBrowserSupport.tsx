import { createContext, useContext, type ReactNode } from "react";

/**
 * 当前宿主是否具备内置浏览器面板。默认 true（桌面 / 孤立渲染保持原行为）；
 * 独立 Web 由 WorkspaceShellLayout 显式提供 false。
 */
const EmbeddedBrowserSupportContext = createContext(true);

export function EmbeddedBrowserSupportProvider({
  supported,
  children,
}: {
  supported: boolean;
  children: ReactNode;
}) {
  return (
    <EmbeddedBrowserSupportContext.Provider value={supported}>
      {children}
    </EmbeddedBrowserSupportContext.Provider>
  );
}

export function useSupportsEmbeddedBrowser(): boolean {
  return useContext(EmbeddedBrowserSupportContext);
}

/**
 * 无内置浏览器时，`file://` 目标只会退化成 `window.open(file://...)`，浏览器会拦截，
 * 入口应直接隐藏；http(s) 目标仍可退回新标签页。
 */
export function isBrowserOpenUnavailable(url: string, supportsEmbeddedBrowser: boolean): boolean {
  return !supportsEmbeddedBrowser && /^file:/iu.test(url);
}
