import { requireNativeViewManager } from "expo-modules-core";
import { forwardRef, useCallback, useImperativeHandle, useRef, type ComponentType } from "react";
import { Platform, type StyleProp, type ViewStyle } from "react-native";

export interface TsnetWebViewNavEvent {
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  loading: boolean;
}

export interface TsnetWebViewProgressEvent {
  progress: number;
}

export interface TsnetWebViewErrorEvent {
  url: string;
  code: number;
  description: string;
}

export interface TsnetWebViewSslErrorEvent {
  host: string;
  url: string;
  fingerprintSha256: string;
  subject: string;
  issuer: string;
  isTailnetHost: boolean;
}

export interface TsnetWebViewDownloadEvent {
  url: string;
  filename: string;
  mimeType: string;
}

export interface TsnetWebViewHandle {
  loadUrl: (url: string) => Promise<void>;
  goBack: () => Promise<boolean>;
  goForward: () => Promise<boolean>;
  reload: () => Promise<void>;
  stopLoading: () => Promise<void>;
  respondSslError: (proceed: boolean, remember: boolean) => Promise<void>;
}

interface NativeEvent<T> {
  nativeEvent: T;
}

interface NativeTsnetWebViewProps {
  initialUrl: string;
  desktopMode?: boolean;
  style?: StyleProp<ViewStyle>;
  onNavigationStateChange?: (event: NativeEvent<TsnetWebViewNavEvent>) => void;
  onProgress?: (event: NativeEvent<TsnetWebViewProgressEvent>) => void;
  onLoadError?: (event: NativeEvent<TsnetWebViewErrorEvent>) => void;
  onSslError?: (event: NativeEvent<TsnetWebViewSslErrorEvent>) => void;
  onDownloadRequest?: (event: NativeEvent<TsnetWebViewDownloadEvent>) => void;
}

export interface TsnetWebViewProps {
  initialUrl: string;
  desktopMode?: boolean;
  style?: StyleProp<ViewStyle>;
  onNavigationStateChange?: (event: TsnetWebViewNavEvent) => void;
  onProgress?: (event: TsnetWebViewProgressEvent) => void;
  onLoadError?: (event: TsnetWebViewErrorEvent) => void;
  onSslError?: (event: TsnetWebViewSslErrorEvent) => void;
  onDownloadRequest?: (event: TsnetWebViewDownloadEvent) => void;
}

let cachedNativeView: ComponentType<
  NativeTsnetWebViewProps & { ref?: React.Ref<TsnetWebViewHandle> }
> | null = null;
let nativeViewResolved = false;

function getNativeWebView() {
  if (nativeViewResolved) return cachedNativeView;
  nativeViewResolved = true;
  if (Platform.OS !== "android") return null;
  try {
    cachedNativeView = requireNativeViewManager<
      NativeTsnetWebViewProps & { ref?: React.Ref<TsnetWebViewHandle> }
    >("PaseoTsnet");
  } catch {
    cachedNativeView = null;
  }
  return cachedNativeView;
}

export function isTsnetWebViewAvailable(): boolean {
  return getNativeWebView() !== null;
}

export const TsnetWebView = forwardRef<TsnetWebViewHandle, TsnetWebViewProps>(function TsnetWebView(
  {
    initialUrl,
    desktopMode = false,
    style,
    onNavigationStateChange,
    onProgress,
    onLoadError,
    onSslError,
    onDownloadRequest,
  },
  ref,
) {
  const innerRef = useRef<TsnetWebViewHandle | null>(null);
  const NativeView = getNativeWebView();

  useImperativeHandle(
    ref,
    () => ({
      loadUrl: async (url) => {
        await innerRef.current?.loadUrl?.(url);
      },
      goBack: async () => {
        const result = await innerRef.current?.goBack?.();
        return Boolean(result);
      },
      goForward: async () => {
        const result = await innerRef.current?.goForward?.();
        return Boolean(result);
      },
      reload: async () => {
        await innerRef.current?.reload?.();
      },
      stopLoading: async () => {
        await innerRef.current?.stopLoading?.();
      },
      respondSslError: async (proceed, remember) => {
        await innerRef.current?.respondSslError?.(proceed, remember);
      },
    }),
    [],
  );

  const handleNavStateChange = useCallback(
    (e: NativeEvent<TsnetWebViewNavEvent>) => {
      onNavigationStateChange?.(e.nativeEvent);
    },
    [onNavigationStateChange],
  );
  const handleProgress = useCallback(
    (e: NativeEvent<TsnetWebViewProgressEvent>) => {
      onProgress?.(e.nativeEvent);
    },
    [onProgress],
  );
  const handleLoadError = useCallback(
    (e: NativeEvent<TsnetWebViewErrorEvent>) => {
      onLoadError?.(e.nativeEvent);
    },
    [onLoadError],
  );
  const handleSslError = useCallback(
    (e: NativeEvent<TsnetWebViewSslErrorEvent>) => {
      onSslError?.(e.nativeEvent);
    },
    [onSslError],
  );
  const handleDownloadRequest = useCallback(
    (e: NativeEvent<TsnetWebViewDownloadEvent>) => {
      onDownloadRequest?.(e.nativeEvent);
    },
    [onDownloadRequest],
  );

  if (!NativeView) return null;

  return (
    <NativeView
      ref={innerRef}
      initialUrl={initialUrl}
      desktopMode={desktopMode}
      style={style}
      onNavigationStateChange={handleNavStateChange}
      onProgress={handleProgress}
      onLoadError={handleLoadError}
      onSslError={handleSslError}
      onDownloadRequest={handleDownloadRequest}
    />
  );
});
