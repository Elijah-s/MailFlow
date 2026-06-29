import { useState, useEffect } from 'react';
import Shell from './components/Shell';
import Login from './components/Login';
import ShareReportPage from './components/ShareReportPage';
import { Loader } from 'lucide-react';

export interface User {
  id: number;
  username: string;
  displayName: string;
  role: 'superadmin' | 'admin' | 'agent';
  department?: 'operations' | 'support' | 'agent';
  avatar?: string | null;
}

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  // 检查是否为分享页面
  const isSharePage = window.location.pathname.startsWith('/share/');

  useEffect(() => {
    // Check if user is already logged in and validate token
    const validateSession = async () => {
      const token = localStorage.getItem('token');
      const savedUser = localStorage.getItem('user');

      if (token && savedUser) {
        try {
          // Validate token by calling a protected endpoint
          const response = await fetch('/api/auth/me', {
            headers: { 'Authorization': `Bearer ${token}` }
          });

          if (response.ok) {
            // Token 有效，使用 API 返回的最新用户数据（而非 localStorage 中的旧数据）
            const freshUserData = await response.json();
            localStorage.setItem('user', JSON.stringify(freshUserData));
            setUser(freshUserData);
          } else {
            // Token is invalid, clear localStorage
            console.log('[App] Token invalid, redirecting to login');
            localStorage.removeItem('token');
            localStorage.removeItem('user');
          }
        } catch (err) {
          console.error('Failed to validate session:', err);
          localStorage.removeItem('token');
          localStorage.removeItem('user');
        }
      }
      setLoading(false);
    };

    validateSession();
  }, [isSharePage]);

  const handleLoginSuccess = (userData: User) => {
    setUser(userData);
  };

  const handleLogout = () => {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    setUser(null);
  };

  // 分享页面：需要登录才能查看
  if (isSharePage) {
    if (loading) {
      return (
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100vh',
          backgroundColor: '#f8f9fa',
          color: '#666'
        }}>
          <Loader size={24} className="spinning" style={{ marginRight: 8 }} />
          验证身份中...
        </div>
      );
    }
    if (user) {
      return <ShareReportPage />;
    }
    return <Login onLoginSuccess={handleLoginSuccess} />;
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
    return <Login onLoginSuccess={handleLoginSuccess} />;
  }

  return <Shell user={user} onLogout={handleLogout} />;
}

export default App;
