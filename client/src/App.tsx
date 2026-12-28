import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Shell from './components/Shell';
import Login from './components/Login';
import { Loader, Lock, RefreshCw } from 'lucide-react';
import { invalidateCategoriesCache } from './api/categoriesCache';
import {
  AUTHORIZATION_KEYSET_VERSION,
  AUTHORIZATION_KEYSET_VERSION_HEADER,
  AuthorizationProvider,
  fetchCurrentUser,
  type CurrentUser,
} from './auth/authorization';
import { classifyAuthorizationResponse } from './auth/authorizationEvents';

const ShareReportPage = lazy(() => import('./components/ShareReportPage'));

type User = CurrentUser;

type CloseableConnection = {
  close: () => void;
  addEventListener: (type: 'close', listener: EventListener, options?: AddEventListenerOptions) => void;
};

function createTrackedWebSocketConstructor(
  OriginalWebSocket: typeof WebSocket,
  trackConnection: (connection: CloseableConnection) => void,
): typeof WebSocket {
  const TrackedWebSocket = function (
    this: WebSocket,
    url: string | URL,
    protocols?: string | string[],
  ): WebSocket {
    const connection = protocols === undefined
      ? new OriginalWebSocket(url)
      : new OriginalWebSocket(url, protocols);
    trackConnection(connection);
    return connection;
  } as unknown as typeof WebSocket;
  Object.setPrototypeOf(TrackedWebSocket, OriginalWebSocket);
  TrackedWebSocket.prototype = OriginalWebSocket.prototype;
  return TrackedWebSocket;
}

function createTrackedEventSourceConstructor(
  OriginalEventSource: typeof EventSource,
  trackConnection: (connection: CloseableConnection) => void,
): typeof EventSource {
  const TrackedEventSource = function (
    this: EventSource,
    url: string | URL,
    eventSourceInitDict?: EventSourceInit,
  ): EventSource {
    const connection = eventSourceInitDict === undefined
      ? new OriginalEventSource(url)
      : new OriginalEventSource(url, eventSourceInitDict);
    trackConnection(connection);
    return connection;
  } as unknown as typeof EventSource;
  Object.setPrototypeOf(TrackedEventSource, OriginalEventSource);
  TrackedEventSource.prototype = OriginalEventSource.prototype;
  return TrackedEventSource;
}

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [authUnavailable, setAuthUnavailable] = useState(false);
  const activeConnectionsRef = useRef(new Set<CloseableConnection>());

  // 检查是否为分享页面
  const isSharePage = window.location.pathname.startsWith('/share/');

  useEffect(() => {
    const trackConnection = (connection: CloseableConnection) => {
      activeConnectionsRef.current.add(connection);
      connection.addEventListener('close', () => {
        activeConnectionsRef.current.delete(connection);
      }, { once: true });
    };

    const OriginalWebSocket = window.WebSocket;
    const OriginalEventSource = window.EventSource;

    if (OriginalWebSocket) {
      window.WebSocket = createTrackedWebSocketConstructor(OriginalWebSocket, trackConnection);
    }

    if (OriginalEventSource) {
      window.EventSource = createTrackedEventSourceConstructor(OriginalEventSource, trackConnection);
    }

    return () => {
      if (window.WebSocket !== OriginalWebSocket) window.WebSocket = OriginalWebSocket;
      if (window.EventSource !== OriginalEventSource) window.EventSource = OriginalEventSource;
    };
  }, []);

  useEffect(() => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await originalFetch(input, init);
      void classifyAuthorizationResponse(response);
      return response;
    }) as typeof window.fetch;

    return () => {
      window.fetch = originalFetch;
    };
  }, []);

  const clearSession = useCallback(() => {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    invalidateCategoriesCache();
    setUser(null);
    setAuthUnavailable(false);
  }, []);

  const handleCurrentUserLoadFailure = useCallback((error: unknown) => {
    const statusCode = (error as { status?: number }).status;
    if (statusCode === 401) {
      clearSession();
      return;
    }
    setUser(null);
    setAuthUnavailable(true);
  }, [clearSession]);

  const validateSession = useCallback(async () => {
    const token = localStorage.getItem('token');

    if (token) {
      try {
        const freshUserData = await fetchCurrentUser();
        localStorage.setItem('user', JSON.stringify(freshUserData));
        setUser(freshUserData);
        setAuthUnavailable(false);
      } catch (err) {
        console.error('Failed to validate session:', err);
        handleCurrentUserLoadFailure(err);
      }
    } else {
      setAuthUnavailable(false);
    }
    setLoading(false);
  }, [handleCurrentUserLoadFailure]);

  useEffect(() => {
    let active = true;
    const token = localStorage.getItem('token');

    const run = async () => {
      if (token) {
        try {
          const freshUserData = await fetchCurrentUser();
          if (!active) return;
          localStorage.setItem('user', JSON.stringify(freshUserData));
          setUser(freshUserData);
          setAuthUnavailable(false);
        } catch (err) {
          if (!active) return;
          console.error('Failed to validate session:', err);
          handleCurrentUserLoadFailure(err);
        }
      }
      if (active) {
        setLoading(false);
      }
    };

    void run();
    return () => {
      active = false;
    };
  }, [isSharePage, handleCurrentUserLoadFailure]);

  const handleLoginSuccess = async () => {
    setLoading(true);
    await validateSession();
  };

  const closeActiveConnections = () => {
    for (const connection of activeConnectionsRef.current) {
      connection.close();
    }
    activeConnectionsRef.current.clear();
  };

  const handleLogout = async () => {
    const token = localStorage.getItem('token');
    if (token) {
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`,
          [AUTHORIZATION_KEYSET_VERSION_HEADER]: AUTHORIZATION_KEYSET_VERSION,
        },
      });
      if (!response.ok && response.status !== 401) {
        throw new Error('Logout request failed');
      }
    }

    closeActiveConnections();
    clearSession();
  };

  // 分享页面：需要登录才能查看
  if (isSharePage) {
    if (loading) {
      return (
        <div className="share-gate-page">
          <div className="share-gate-loading">
            <Loader size={16} className="spinning" />
            <span>验证身份中…</span>
          </div>
        </div>
      );
    }
    if (user) {
      return (
        <Suspense
          fallback={
            <div className="share-gate-page">
              <div className="share-gate-loading">
                <Loader size={16} className="spinning" />
                <span>加载报告中…</span>
              </div>
            </div>
          }
        >
          <ShareReportPage />
        </Suspense>
      );
    }
    if (authUnavailable) {
      return (
        <div className="auth-blocking-state">
          <h1>权限状态需要刷新</h1>
          <p>当前权限信息不可用，请重新登录系统或稍后重试。</p>
          <button type="button" onClick={() => void validateSession()}>重试</button>
        </div>
      );
    }
    return (
      <main className="share-gate-page">
        <section className="share-gate" aria-labelledby="share-gate-title">
          <header className="share-gate-masthead">
            <span className="share-gate-brand">
              <Lock size={14} strokeWidth={2.2} aria-hidden="true" />
              <span>MailFlow</span>
            </span>
            <span className="share-gate-meta">团队报告 · 身份验证</span>
          </header>

          <h1 id="share-gate-title" className="share-gate-title">需要验证身份</h1>
          <p className="share-gate-lede">
            此报告仅限已授权用户查看。请先登录 <strong>MailFlow</strong> 完成身份验证，再重新打开或刷新此分享链接。
          </p>

          <div className="share-gate-actions">
            <a href="/" className="share-gate-primary">
              <span>前往登录</span>
            </a>
            <button
              type="button"
              className="share-gate-secondary"
              onClick={() => void validateSession()}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>已登录，刷新验证</span>
            </button>
          </div>
        </section>
      </main>
    );
  }

  if (loading) {
    return (
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        height: '100vh',
        backgroundColor: 'var(--bg-core)',
        color: 'var(--text-secondary)'
      }}>
        <Loader size={24} className="spinning" style={{ marginRight: 8 }} />
        加载中...
      </div>
    );
  }

  if (!user) {
    if (authUnavailable) {
      return (
        <div className="auth-blocking-state">
          <h1>权限状态需要刷新</h1>
          <p>当前权限信息不可用，请重新登录系统或稍后重试。</p>
          <button type="button" onClick={() => void validateSession()}>重试</button>
        </div>
      );
    }
    return <Login onLoginSuccess={handleLoginSuccess} />;
  }

  return (
    <AuthorizationProvider
      key={`${user.id}:${user.authorization.authorizationVersion}`}
      initialUser={user}
      onUserChange={setUser}
      onUnauthenticated={clearSession}
    >
      <Shell onLogout={handleLogout} />
    </AuthorizationProvider>
  );
}

export default App;
