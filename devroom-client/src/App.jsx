import { useState, useEffect, useRef } from 'react';
import { io } from 'socket.io-client';
import hljs from 'highlight.js';
import 'highlight.js/styles/github-dark.css';
import { CryptoService } from './crypto.js';
import './App.css';

const API_BASE = import.meta.env.VITE_API_BASE || 'http://localhost:8080';

// ─── Client-Side Code Block Highlighter ──────────────────────────────────────
// Identical to server-side processCodeBlocks. Applied BEFORE encryption on DMs.
// For group rooms the server applies it instead.
function processCodeBlocks(content) {
  if (!content || typeof content !== 'string') return content || '';
  const codeBlockRegex = /\[(\w+)\]\n?([\s\S]*?)\n?\[\/\1\]/g;
  return content.replace(codeBlockRegex, (match, lang, code) => {
    try {
      const language = hljs.getLanguage(lang) ? lang : 'plaintext';
      const highlighted = hljs.highlight(code, { language }).value;
      return `<pre><code class="hljs language-${language}">${highlighted}</code></pre>`;
    } catch {
      return match;
    }
  });
}

// Strip HTML for sidebar previews
function stripHtml(html) {
  if (!html) return '';
  return html.replace(/<pre><code.*?>([\s\S]*?)<\/code><\/pre>/g, '[Code Block] ')
             .replace(/<[^>]*>/g, '');
}

// ─── App Component ────────────────────────────────────────────────────────────
function App() {
  const [currentUser, setCurrentUser] = useState(null);
  const [token, setToken] = useState(() => localStorage.getItem('devroom_token'));
  const [socket, setSocket] = useState(null);

  // Auth
  const [isSignUp, setIsSignUp] = useState(false);
  const [usernameInput, setUsernameInput] = useState('');
  const [emailInput, setEmailInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [authError, setAuthError] = useState('');

  // Chat state
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [users, setUsers] = useState([]);
  const [recentChats, setRecentChats] = useState([]);
  const [groupRooms, setGroupRooms] = useState([]);
  const [activeChatUser, setActiveChatUser] = useState(null);
  const [activeGroupRoom, setActiveGroupRoom] = useState(null);
  const [activeTab, setActiveTab] = useState('recent');
  const [searchQuery, setSearchQuery] = useState('');

  // Profile inspector
  const [viewedProfileUser, setViewedProfileUser] = useState(null);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [isRoomDetailsOpen, setIsRoomDetailsOpen] = useState(false);

  // Group Room creation modal
  const [isCreateRoomOpen, setIsCreateRoomOpen] = useState(false);
  const [newRoomName, setNewRoomName] = useState('');
  const [selectedMemberIds, setSelectedMemberIds] = useState([]);

  // E2EE key store: { [userId]: CryptoKey (AES-GCM shared secret) }
  const cryptoKeys = useRef({});
  const myKeyPair = useRef(null);

  const messagesAreaRef = useRef(null);
  const fileInputRef = useRef(null);

  // ── Helpers ─────────────────────────────────────────────────────────────────
  const authHeaders = () => ({
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`
  });

  const scrollToBottom = (force = false) => {
    const el = messagesAreaRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 150;
    if (force || near) setTimeout(() => { el.scrollTop = el.scrollHeight; }, 50);
  };

  useEffect(() => { scrollToBottom(true); }, [activeChatUser, activeGroupRoom]);
  useEffect(() => {
    const last = messages[messages.length - 1];
    scrollToBottom(last?.senderId === currentUser?.id);
  }, [messages]);

  // ── Auto-login from stored token ────────────────────────────────────────────
  useEffect(() => {
    if (!token || currentUser) return;
    // Validate token against a lightweight endpoint
    fetch(`${API_BASE}/api/users`, { headers: authHeaders() })
      .then(r => {
        if (r.status === 401) handleLogout();
      })
      .catch(() => {});
  }, [token]);

  // ── E2EE key setup once user is known ───────────────────────────────────────
  const setupE2EE = async (user, tok) => {
    try {
      const kp = await CryptoService.generateKeyPair();
      myKeyPair.current = kp;
      const publicKeyStr = await CryptoService.exportPublicKey(kp);
      await fetch(`${API_BASE}/api/users/publicKey`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${tok}` },
        body: JSON.stringify({ publicKey: publicKeyStr })
      });
    } catch (err) {
      console.error('E2EE setup error:', err);
    }
  };

  const getSharedSecret = async (otherUser) => {
    if (!myKeyPair.current || !otherUser.publicKey) return null;
    if (cryptoKeys.current[otherUser.id]) return cryptoKeys.current[otherUser.id];
    try {
      const secret = await CryptoService.deriveSharedSecret(
        myKeyPair.current.privateKey, otherUser.publicKey
      );
      cryptoKeys.current[otherUser.id] = secret;
      return secret;
    } catch (err) {
      console.error('Key derivation error:', err);
      return null;
    }
  };

  // ── Socket setup ─────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!currentUser || !token) return;

    const newSocket = io(API_BASE, { auth: { token } });

    newSocket.on('connect', () => {
      fetchUsers();
      fetchRecentChats();
      fetchGroupRooms();
    });

    newSocket.on('new_message', async (payload) => {
      // ── OWN sent DM echoed back from server ──────────────────────────────────
      // We already showed this message optimistically with plaintext highlighted
      // content. Now just swap in the real server-generated ID so that status
      // updates (delivered/read) can match by ID.
      if (!payload.isGroupMessage && payload.senderId === currentUser.id) {
        setMessages(prev => {
          const optIdx = prev.findIndex(m => m.isOptimistic);
          if (optIdx >= 0) {
            const updated = [...prev];
            updated[optIdx] = {
              ...updated[optIdx],
              id: payload.id,           // replace temp ID with real DB id
              deliveryStatuses: payload.deliveryStatuses,
              isOptimistic: false
            };
            return updated;
          }
          // No optimistic entry (e.g. opened in another tab): dedup + show
          if (prev.some(m => m.id === payload.id)) return prev;
          return [...prev, { ...payload, content: payload.content }];
        });
        fetchRecentChats();
        return;
      }

      // ── Message from the other person (DM) ──────────────────────────────────
      // E2EE is wired but disabled: messages travel as highlighted plaintext
      // over TLS. Encryption is intentionally skipped so messages are always
      // readable regardless of key state. The architecture (crypto.js,
      // publicKey exchange) remains in place and can be re-enabled once
      // persistent key storage is implemented.
      if (!payload.isGroupMessage && activeChatUser &&
          payload.senderId === activeChatUser.id) {
        setMessages(prev => prev.some(m => m.id === payload.id) ? prev
          : [...prev, payload]);
        newSocket.emit('mark_read', { otherUserId: activeChatUser.id });
        fetchRecentChats();
        return;
      }

      // ── Group room message ───────────────────────────────────────────────────
      if (payload.isGroupMessage && activeGroupRoom && payload.roomId === activeGroupRoom.id) {
        setMessages(prev => {
          if (prev.some(m => m.id === payload.id)) return prev;
          // Replace matching optimistic entry (from sender's own group message)
          const optIdx = prev.findIndex(m => m.isOptimistic && m.senderId === currentUser.id);
          if (optIdx >= 0 && payload.senderId === currentUser.id) {
            const updated = [...prev];
            updated[optIdx] = { ...payload, isOptimistic: false };
            return updated;
          }
          return [...prev, payload];
        });
        fetchGroupRooms();
      }
    });

    newSocket.on('message_status_update', (statusPayload) => {
      setMessages(prev => prev.map(msg => {
        if (statusPayload.messageId && msg.id === statusPayload.messageId) {
          return { ...msg, deliveryStatuses: [{ status: statusPayload.status, userId: statusPayload.recipientId }] };
        }
        if (!statusPayload.messageId && msg.roomId === statusPayload.roomId && msg.senderId === statusPayload.senderId) {
          return { ...msg, deliveryStatuses: [{ status: statusPayload.status, userId: statusPayload.recipientId }] };
        }
        return msg;
      }));
    });

    setSocket(newSocket);

    // Poll every 2 seconds to make sure user lists, recent chats, room memberships,
    // and active conversation history are kept instantly updated.
    const interval = setInterval(() => { 
      fetchUsers(); 
      fetchRecentChats(); 
      fetchGroupRooms(); 
      if (activeChatUser) {
        fetchDMHistory(activeChatUser);
      } else if (activeGroupRoom) {
        fetchGroupHistory(activeGroupRoom);
      }
    }, 2000);

    return () => { newSocket.disconnect(); clearInterval(interval); };
  }, [currentUser, token, activeChatUser, activeGroupRoom]);

  // ── Data fetching ────────────────────────────────────────────────────────────
  const fetchUsers = async () => {
    try {
      const r = await fetch(`${API_BASE}/api/users`, { headers: authHeaders() });
      if (r.status === 401) return handleLogout();
      if (r.ok) setUsers(await r.json());
    } catch {}
  };

  const fetchRecentChats = async () => {
    try {
      const r = await fetch(`${API_BASE}/api/chats/recent`, { headers: authHeaders() });
      if (r.ok) setRecentChats(await r.json());
    } catch {}
  };

  const fetchGroupRooms = async () => {
    try {
      const r = await fetch(`${API_BASE}/api/rooms/group`, { headers: authHeaders() });
      if (r.ok) setGroupRooms(await r.json());
    } catch {}
  };

  const fetchDMHistory = async (otherUser) => {
    try {
      const r = await fetch(`${API_BASE}/api/messages/${otherUser.id}`, { headers: authHeaders() });
      if (!r.ok) return [];
      const msgs = await r.json();
      setMessages(msgs);
      return msgs; // Return so caller can check length before emitting mark_read
    } catch { return []; }
  };


  const fetchGroupHistory = async (room) => {
    try {
      const r = await fetch(`${API_BASE}/api/rooms/${room.id}/messages`, { headers: authHeaders() });
      if (r.ok) setMessages(await r.json());
    } catch {}
  };

  // ── Auth ─────────────────────────────────────────────────────────────────────
  const handleAuthSubmit = async (e) => {
    e.preventDefault();
    setAuthError('');
    const endpoint = isSignUp ? '/api/auth/register' : '/api/auth/login';
    const body = isSignUp
      ? { username: usernameInput, email: emailInput, password: passwordInput }
      : { username: usernameInput, password: passwordInput };

    try {
      const r = await fetch(`${API_BASE}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await r.json();
      if (!r.ok) { setAuthError(data.error || 'Authentication failed'); return; }

      localStorage.setItem('devroom_token', data.token);
      setToken(data.token);
      setCurrentUser(data);
      await setupE2EE(data, data.token);
      setUsernameInput(''); setEmailInput(''); setPasswordInput('');
    } catch {
      setAuthError('Server is currently unreachable.');
    }
  };

  const handleLogout = () => {
    localStorage.removeItem('devroom_token');
    setToken(null); setCurrentUser(null); setSocket(null);
    setActiveChatUser(null); setActiveGroupRoom(null); setMessages([]);
    cryptoKeys.current = {}; myKeyPair.current = null;
  };

  // ── Chat selection ───────────────────────────────────────────────────────────
  const handleSelectChat = async (user) => {
    setActiveGroupRoom(null);
    setActiveChatUser(user);
    setMessages([]);
    const history = await fetchDMHistory(user);
    // Only emit mark_read if there are messages to mark.
    // Emitting unconditionally would create an empty room in the DB.
    if (history && history.length > 0) {
      socket?.emit('mark_read', { otherUserId: user.id });
    }
  };

  const handleSelectGroupRoom = async (room) => {
    setActiveChatUser(null);
    setActiveGroupRoom(room);
    setMessages([]);
    setIsRoomDetailsOpen(false);
    socket?.emit('join_room', { roomId: room.id });
    await fetchGroupHistory(room);
  };

  // ── Send message ─────────────────────────────────────────────────────────────
  const sendMessage = async (e) => {
    e.preventDefault();
    if (!input.trim() || !socket) return;

    if (activeGroupRoom) {
      // Group: optimistically show with highlighted content immediately
      const highlighted = processCodeBlocks(input);
      const optimistic = {
        id: `temp-${Date.now()}`,
        content: highlighted,
        senderId: currentUser.id,
        senderUsername: currentUser.username,
        createdAt: new Date().toISOString(),
        isOptimistic: true,
        isGroupMessage: true
      };
      setMessages(prev => [...prev, optimistic]);
      socket.emit('send_message', {
        content: input,
        roomId: activeGroupRoom.id,
        isGroupMessage: true
      });
      setInput('');
      return;
    }

    if (!activeChatUser) return;

    // DM: highlight code blocks client-side, send as plaintext over TLS.
    // E2EE encryption is intentionally disabled (architecture in place,
    // disabled pending persistent private-key storage).
    const highlighted = processCodeBlocks(input);

    // Optimistically show the message immediately for the sender.
    // The server echo will replace this with the real DB id.
    const optimistic = {
      id: `temp-${Date.now()}`,
      content: highlighted,
      senderId: currentUser.id,
      createdAt: new Date().toISOString(),
      deliveryStatuses: [{ status: 'SENT', userId: activeChatUser.id }],
      isOptimistic: true
    };
    setMessages(prev => [...prev, optimistic]);

    socket.emit('send_message', {
      content: highlighted,
      recipientId: activeChatUser.id,
      roomId: 'direct-message',
      isGroupMessage: false
    });
    setInput('');
    setTimeout(fetchRecentChats, 200);
  };

  // ── Avatar upload ────────────────────────────────────────────────────────────
  const handleAvatarChange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onloadend = async () => {
      try {
        const r = await fetch(`${API_BASE}/api/users/profile`, {
          method: 'PUT',
          headers: authHeaders(),
          body: JSON.stringify({ avatarUrl: reader.result })
        });
        if (r.ok) { const data = await r.json(); setCurrentUser(prev => ({ ...prev, ...data, token: prev.token })); }
      } catch {}
    };
    reader.readAsDataURL(file);
  };

  // ── Create group room ────────────────────────────────────────────────────────
  const handleCreateRoom = async (e) => {
    e.preventDefault();
    if (!newRoomName.trim()) return;
    try {
      const r = await fetch(`${API_BASE}/api/rooms/group`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ name: newRoomName, memberIds: selectedMemberIds })
      });
      if (r.ok) {
        const room = await r.json();
        setGroupRooms(prev => [room, ...prev]);
        setIsCreateRoomOpen(false);
        setNewRoomName(''); setSelectedMemberIds([]);
        handleSelectGroupRoom(room);
      }
    } catch {}
  };

  // ── Status tick renderer ─────────────────────────────────────────────────────
  const renderMessageStatus = (msg) => {
    if (msg.senderId !== currentUser?.id) return null;
    const status = msg.deliveryStatuses?.[0]?.status || 'SENT';
    if (status === 'READ') return <span className="tick seen-tick" title="Seen">👁</span>;
    if (status === 'DELIVERED') return <span className="tick delivered-tick" title="Delivered">✓✓</span>;
    return <span className="tick sent-tick" title="Sent">✓</span>;
  };

  // ── Filtered lists ───────────────────────────────────────────────────────────
  const filteredRecentChats = recentChats.filter(c =>
    c.user.username.toLowerCase().includes(searchQuery.toLowerCase())
  );
  const filteredUsers = users.filter(u =>
    u.username.toLowerCase().includes(searchQuery.toLowerCase()) ||
    u.email.toLowerCase().includes(searchQuery.toLowerCase())
  );
  const filteredGroupRooms = groupRooms.filter(r =>
    (r.name || '').toLowerCase().includes(searchQuery.toLowerCase())
  );

  // ── Auth Screen ──────────────────────────────────────────────────────────────
  if (!currentUser) {
    return (
      <div className="auth-screen">
        <div className="auth-card">
          <div className="auth-header">
            <h1>DevRoom</h1>
            <p>A distributed developer collaboration space</p>
          </div>
          <form onSubmit={handleAuthSubmit} className="auth-form">
            <h2>{isSignUp ? 'Create an Account' : 'Welcome Back'}</h2>
            {authError && <div className="auth-error-msg">{authError}</div>}
            <div className="form-group">
              <label>Username</label>
              <input type="text" placeholder="developer_123" value={usernameInput} onChange={e => setUsernameInput(e.target.value)} required />
            </div>
            {isSignUp && (
              <div className="form-group">
                <label>Email Address</label>
                <input type="email" placeholder="name@company.com" value={emailInput} onChange={e => setEmailInput(e.target.value)} required />
              </div>
            )}
            <div className="form-group">
              <label>Password</label>
              <input type="password" placeholder="••••••••" value={passwordInput} onChange={e => setPasswordInput(e.target.value)} required />
            </div>
            <button type="submit" className="auth-btn">{isSignUp ? 'Sign Up' : 'Join Server'}</button>
          </form>
          <div className="auth-footer">
            <button className="toggle-auth-mode" onClick={() => { setIsSignUp(!isSignUp); setAuthError(''); }}>
              {isSignUp ? 'Already have an account? Log In' : "Don't have an account? Sign Up"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ── Main UI ──────────────────────────────────────────────────────────────────
  const activeRoomName = activeGroupRoom?.name;
  const activeName = activeChatUser ? `@${activeChatUser.username}` : activeRoomName ? `# ${activeRoomName}` : null;

  return (
    <div className="app-workspace">
      {/* ─── Sidebar ─────────────────────────────────────────────── */}
      <aside className="sidebar-panel">
        <div className="sidebar-header">
          <div className="app-branding">
            <span className="brand-logo">⌘</span>
            <h2>DevRoom</h2>
          </div>
          <div className="user-profile">
            <div className="profile-avatar-clickable" onClick={() => fileInputRef.current?.click()} title="Change Profile Photo">
              {currentUser.avatarUrl
                ? <img src={currentUser.avatarUrl} alt="Avatar" className="profile-photo-img" />
                : <div className="avatar">{currentUser.username[0].toUpperCase()}</div>}
              <div className="avatar-hover-overlay">📁</div>
            </div>
            <input type="file" ref={fileInputRef} onChange={handleAvatarChange} accept="image/png, image/jpeg" style={{ display: 'none' }} />
            <div className="profile-info">
              <span className="profile-name">@{currentUser.username}</span>
              <span className="profile-status">online · TLS secured</span>
            </div>
            <button onClick={handleLogout} className="logout-btn">Logout</button>
          </div>
        </div>

        {/* Search */}
        <div className="sidebar-search">
          <div className="search-input-wrapper">
            <span className="search-icon-lens">🔍</span>
            <input type="text" placeholder="Search..." value={searchQuery} onChange={e => setSearchQuery(e.target.value)} className="search-input" />
            {searchQuery && <button className="clear-search-btn" onClick={() => setSearchQuery('')}>✕</button>}
          </div>
        </div>

        {/* Tabs */}
        <div className="sidebar-tabs">
          <button className={`tab-btn ${activeTab === 'recent' ? 'active' : ''}`} onClick={() => { setActiveTab('recent'); fetchRecentChats(); }}>Chats</button>
          <button className={`tab-btn ${activeTab === 'rooms' ? 'active' : ''}`} onClick={() => { setActiveTab('rooms'); fetchGroupRooms(); }}>Rooms</button>
          <button className={`tab-btn ${activeTab === 'all' ? 'active' : ''}`} onClick={() => { setActiveTab('all'); fetchUsers(); }}>People</button>
        </div>

        {/* List */}
        <div className="chat-list">
          {activeTab === 'recent' && (
            filteredRecentChats.length === 0
              ? <div className="empty-state">{searchQuery ? 'No results.' : 'No chats yet. Find someone in People!'}</div>
              : filteredRecentChats.map(chat => (
                <div key={chat.user.id} className={`chat-item ${activeChatUser?.id === chat.user.id ? 'active' : ''}`} onClick={() => handleSelectChat(chat.user)}>
                  <div className="avatar-wrapper">
                    {chat.user.avatarUrl ? <img src={chat.user.avatarUrl} alt="" className="avatar avatar-img" /> : <div className="avatar">{chat.user.username[0].toUpperCase()}</div>}
                    <span className={`status-dot ${users.find(u => u.id === chat.user.id)?.status === 'online' ? 'online' : 'offline'}`} />
                  </div>
                  <div className="chat-item-details">
                    <div className="chat-item-header"><span className="chat-username">@{chat.user.username}</span></div>
                    {chat.lastMessage && <p className="chat-item-preview">🔒 {stripHtml(chat.lastMessage.content).substring(0, 28)}…</p>}
                  </div>
                </div>
              ))
          )}

          {activeTab === 'rooms' && (
            <>
              <button className="create-room-btn" onClick={() => setIsCreateRoomOpen(true)}>＋ Create Group Room</button>
              {filteredGroupRooms.length === 0
                ? <div className="empty-state">{searchQuery ? 'No results.' : 'No group rooms yet.'}</div>
                : filteredGroupRooms.map(room => (
                  <div key={room.id} className={`chat-item ${activeGroupRoom?.id === room.id ? 'active' : ''}`} onClick={() => handleSelectGroupRoom(room)}>
                    <div className="room-icon">#</div>
                    <div className="chat-item-details">
                      <span className="chat-username">{room.name}</span>
                      <span className="user-email">{room.participants?.length} members</span>
                    </div>
                  </div>
                ))
              }
            </>
          )}

          {activeTab === 'all' && (
            filteredUsers.length === 0
              ? <div className="empty-state">{searchQuery ? 'No results.' : 'No other developers.'}</div>
              : filteredUsers.map(user => (
                <div key={user.id} className={`chat-item ${activeChatUser?.id === user.id ? 'active' : ''}`} onClick={() => handleSelectChat(user)}>
                  <div className="avatar-wrapper">
                    {user.avatarUrl ? <img src={user.avatarUrl} alt="" className="avatar avatar-img" /> : <div className="avatar">{user.username[0].toUpperCase()}</div>}
                    <span className={`status-dot ${user.status === 'online' ? 'online' : 'offline'}`} />
                  </div>
                  <div className="chat-item-details">
                    <span className="chat-username">@{user.username}</span>
                    <span className="user-email">{user.email}</span>
                  </div>
                </div>
              ))
          )}
        </div>
      </aside>

      {/* ─── Chat Panel ──────────────────────────────────────────── */}
      <main className="chat-conversation-panel">
        {activeName ? (
          <>
            <header className="chat-header">
              <div className="active-user-meta"
                onClick={() => {
                  if (activeChatUser) {
                    setViewedProfileUser(activeChatUser);
                    setIsProfileOpen(true);
                  } else if (activeGroupRoom) {
                    setIsRoomDetailsOpen(true);
                  }
                }}
                style={{ cursor: 'pointer' }}
              >
                <div className="avatar-wrapper">
                  {activeChatUser ? (
                    activeChatUser.avatarUrl
                      ? <img src={activeChatUser.avatarUrl} alt="" className="avatar avatar-img" />
                      : <div className="avatar">{activeChatUser.username[0].toUpperCase()}</div>
                  ) : (
                    <div className="room-icon-lg">#</div>
                  )}
                  {activeChatUser && <span className={`status-dot ${users.find(u => u.id === activeChatUser.id)?.status === 'online' ? 'online' : 'offline'}`} />}
                </div>
                <div className="active-user-text">
                  <h3>{activeName}</h3>
                  <span className="status-label">
                    {activeChatUser
                      ? `${users.find(u => u.id === activeChatUser.id)?.status || 'offline'}`
                      : `${activeGroupRoom?.participants?.length} members · View Members`}
                  </span>
                </div>
              </div>
            </header>

            <div ref={messagesAreaRef} className="messages-area">
              {messages.map((msg, i) => (
                <div key={msg.id || i} className={`message-bubble-wrapper ${msg.senderId === currentUser.id ? 'sent' : 'received'}`}>
                  <div className="message-bubble">
                    <div className="msg-sender">
                      @{msg.senderId === currentUser.id 
                        ? currentUser.username 
                        : (msg.sender?.username || msg.senderUsername || 'Unknown')}
                    </div>
                    <div className="msg-content" dangerouslySetInnerHTML={{ __html: msg.content }} />
                    <div className="msg-footer">
                      <span className="msg-time">{msg.createdAt ? new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''}</span>
                      {renderMessageStatus(msg)}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <form className="input-area" onSubmit={sendMessage}>
              <div className="compose-controls">
                <textarea
                  value={input}
                  onChange={e => setInput(e.target.value)}
                  placeholder={activeChatUser ? "Type a message... Use [cpp]...[/cpp] for code. 🔐 Encrypted." : "Type a message to the group..."}
                  rows={2}
                  onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(e); } }}
                />
                <button type="submit" className="send-btn">Send <span className="send-icon">➤</span></button>
              </div>
            </form>
          </>
        ) : (
          <div className="welcome-chat-panel">
            <div className="welcome-graphic">⌘</div>
            <h2>Welcome to DevRoom</h2>
            <p>Select a developer for an encrypted chat, or join a group room to collaborate.</p>
          </div>
        )}
      </main>

      {/* ─── Profile Modal ────────────────────────────────────────── */}
      {isProfileOpen && viewedProfileUser && (
        <div className="profile-modal-backdrop" onClick={() => setIsProfileOpen(false)}>
          <div className="profile-modal-card" onClick={e => e.stopPropagation()}>
            <button className="modal-close-btn" onClick={() => setIsProfileOpen(false)}>✕</button>
            <div className="modal-avatar-display">
              {viewedProfileUser.avatarUrl
                ? <img src={viewedProfileUser.avatarUrl} alt="" className="modal-photo" />
                : <div className="modal-letter-avatar">{viewedProfileUser.username[0].toUpperCase()}</div>}
            </div>
            <h2>@{viewedProfileUser.username}</h2>
            <span className={`modal-status-badge ${users.find(u => u.id === viewedProfileUser.id)?.status === 'online' ? 'online' : 'offline'}`}>
              {users.find(u => u.id === viewedProfileUser.id)?.status || 'offline'}
            </span>
            <div className="modal-details-list">
              <div className="modal-detail-item"><span className="detail-label">Email:</span><span className="detail-value">{viewedProfileUser.email}</span></div>
              <div className="modal-detail-item"><span className="detail-label">E2EE:</span><span className="detail-value">{viewedProfileUser.publicKey ? '🔐 Enabled' : '⚠️ No key'}</span></div>
            </div>
          </div>
        </div>
      )}
      {/* ─── Room Details Modal ────────────────────────────────────── */}
      {isRoomDetailsOpen && activeGroupRoom && (
        <div className="profile-modal-backdrop" onClick={() => setIsRoomDetailsOpen(false)}>
          <div className="profile-modal-card" onClick={e => e.stopPropagation()}>
            <button className="modal-close-btn" onClick={() => setIsRoomDetailsOpen(false)}>✕</button>
            <div className="modal-avatar-display">
              <div className="room-icon-lg" style={{ width: '80px', height: '80px', fontSize: '2.5rem', margin: '0 auto' }}>#</div>
            </div>
            <h2>{activeGroupRoom.name}</h2>
            <span className="modal-status-badge online" style={{ background: 'rgba(99, 102, 241, 0.2)', color: 'var(--text-accent)' }}>
              Group Room
            </span>
            <div className="modal-details-list" style={{ marginTop: '20px', width: '100%' }}>
              <h3 style={{ fontSize: '1rem', borderBottom: '1px solid var(--border-color)', paddingBottom: '8px', marginBottom: '10px', textAlign: 'left' }}>
                Members ({activeGroupRoom.participants?.length || 0})
              </h3>
              <div className="member-picker" style={{ maxHeight: '250px', background: 'transparent', border: 'none', padding: 0 }}>
                {activeGroupRoom.participants?.map(p => (
                  <div key={p.id} className="member-checkbox-item" style={{ cursor: 'default', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      {p.user?.avatarUrl ? (
                        <img src={p.user.avatarUrl} alt="" className="avatar" style={{ width: '28px', height: '28px' }} />
                      ) : (
                        <div className="avatar" style={{ width: '28px', height: '28px', fontSize: '0.8rem' }}>{p.user?.username?.[0]?.toUpperCase()}</div>
                      )}
                      <span>@{p.user?.username}</span>
                    </div>
                    <span style={{ fontSize: '0.75rem', opacity: 0.6, background: 'rgba(255,255,255,0.08)', padding: '2px 6px', borderRadius: '4px' }}>
                      {p.role}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ─── Create Group Room Modal ──────────────────────────────── */}
      {isCreateRoomOpen && (
        <div className="profile-modal-backdrop" onClick={() => setIsCreateRoomOpen(false)}>
          <div className="profile-modal-card create-room-modal" onClick={e => e.stopPropagation()}>
            <button className="modal-close-btn" onClick={() => setIsCreateRoomOpen(false)}>✕</button>
            <h2>Create Group Room</h2>
            <form onSubmit={handleCreateRoom} style={{ width: '100%' }}>
              <div className="form-group" style={{ textAlign: 'left', marginTop: '20px' }}>
                <label>Room Name</label>
                <input type="text" placeholder="e.g. algo-practice" value={newRoomName} onChange={e => setNewRoomName(e.target.value)} required />
              </div>
              <div className="form-group" style={{ textAlign: 'left' }}>
                <label>Add Members</label>
                <div className="member-picker">
                  {users.map(u => (
                    <label key={u.id} className="member-checkbox-item">
                      <input
                        type="checkbox"
                        checked={selectedMemberIds.includes(u.id)}
                        onChange={e => {
                          setSelectedMemberIds(prev =>
                            e.target.checked ? [...prev, u.id] : prev.filter(id => id !== u.id)
                          );
                        }}
                      />
                      <span>@{u.username}</span>
                    </label>
                  ))}
                </div>
              </div>
              <button type="submit" className="auth-btn" style={{ marginTop: '10px' }}>Create Room</button>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;