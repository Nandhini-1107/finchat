import React, { useState, useRef, useEffect } from 'react';

const API_BASE = (import.meta.env.VITE_API_BASE_URL || '/api').replace(/\/+$/, '');

function nextActivityId(counter) {
  return `act-${String(counter).padStart(3, '0')}`;
}

export default function App() {
  const [tenantId, setTenantId] = useState('tenant-local');
  const [userId, setUserId] = useState('user-local-d');
  const [conversationId, setConversationId] = useState('local-conv-001');
  const [conversationType, setConversationType] = useState('personal');
  const [userGroups, setUserGroups] = useState('');
  const [activityCounter, setActivityCounter] = useState(1);
  const [customActivityId, setCustomActivityId] = useState('');
  const [reuseLastActivity, setReuseLastActivity] = useState(false);
  const [lastActivityId, setLastActivityId] = useState('');

  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState([]);
  const [expandedJson, setExpandedJson] = useState({});
  const [error, setError] = useState('');
  const bottomRef = useRef(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, loading]);

  async function sendMessage(overrideText = null) {
    const question = (overrideText ?? input).trim();
    if (!question || loading) return;

    const activityId = reuseLastActivity && lastActivityId
      ? lastActivityId
      : (customActivityId.trim() || nextActivityId(activityCounter));

    const payload = {
      question,
      conversationId: conversationId.trim() || undefined,
      activityId: activityId || undefined,
      conversationType: conversationType || undefined,
      tenantId: tenantId.trim() || undefined,
      userId: userId.trim() || undefined
    };

    const headers = { 'Content-Type': 'application/json' };
    if (tenantId.trim()) headers['x-user-tenant-id'] = tenantId.trim();
    if (userId.trim()) headers['x-user-id'] = userId.trim();
    if (userGroups.trim()) headers['x-user-groups'] = userGroups.trim();

    if (overrideText === null) setInput('');
    setError('');
    setLoading(true);
    setLastActivityId(activityId);
    if (!reuseLastActivity && !customActivityId.trim()) {
      setActivityCounter((c) => c + 1);
    }

    const userMsgId = `u-${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      { id: userMsgId, role: 'user', text: question, meta: { activityId, conversationId, userId, tenantId } }
    ]);

    try {
      const res = await fetch(`${API_BASE}/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload)
      });
      const rawText = await res.text();
      let data = {};
      try {
        data = JSON.parse(rawText);
      } catch {
        data = { answer: rawText, status: `HTTP_${res.status}` };
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          text: data.answer || data.message || JSON.stringify(data),
          httpStatus: res.status,
          data
        }
      ]);
    } catch (err) {
      setError(`Request failed: ${err.message}. Is "func start" running on port 7071?`);
    } finally {
      setLoading(false);
    }
  }

  function handleNewConversation() {
    const suffix = String(Date.now()).slice(-4);
    setConversationId(`local-conv-${suffix}`);
    setMessages([]);
    setLastActivityId('');
    setReuseLastActivity(false);
    setError('');
  }

  function toggleJson(id) {
    setExpandedJson((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  return (
    <div className="layout">
      <aside className="sidebar">
        <h1>FinChat Tester</h1>
        <p className="subtitle">Local Teams Session &amp; Follow-Up UI</p>

        <div className="field">
          <label>Tenant ID</label>
          <input value={tenantId} onChange={(e) => setTenantId(e.target.value)} placeholder="tenant-local" />
        </div>

        <div className="field">
          <label>User ID</label>
          <input value={userId} onChange={(e) => setUserId(e.target.value)} placeholder="user-local-d" />
        </div>

        <div className="field">
          <label>Conversation ID</label>
          <input value={conversationId} onChange={(e) => setConversationId(e.target.value)} placeholder="local-conv-001" />
        </div>

        <div className="field">
          <label>Conversation Type</label>
          <select value={conversationType} onChange={(e) => setConversationType(e.target.value)}>
            <option value="personal">personal</option>
            <option value="groupChat">groupChat</option>
            <option value="channel">channel</option>
          </select>
        </div>

        <div className="field">
          <label>User Groups (optional)</label>
          <input value={userGroups} onChange={(e) => setUserGroups(e.target.value)} placeholder="Finance,Admin" />
        </div>

        <div className="field">
          <label>Custom Activity ID (optional)</label>
          <input
            value={customActivityId}
            onChange={(e) => setCustomActivityId(e.target.value)}
            placeholder={`Auto: ${nextActivityId(activityCounter)}`}
          />
        </div>

        <label className="checkbox">
          <input
            type="checkbox"
            checked={reuseLastActivity}
            onChange={(e) => setReuseLastActivity(e.target.checked)}
            disabled={!lastActivityId}
          />
          Reuse last Activity ID {lastActivityId ? `(${lastActivityId})` : ''}
        </label>

        <div className="btn-group">
          <button className="btn secondary" onClick={() => sendMessage('start over')} disabled={loading}>
            Reset Context
          </button>
          <button className="btn secondary" onClick={handleNewConversation}>
            New Conversation
          </button>
          <button className="btn secondary" onClick={() => setMessages([])}>
            Clear UI
          </button>
        </div>

        <div className="hint">
          <strong>Endpoint:</strong> <code>{API_BASE}/chat</code>
        </div>
      </aside>

      <main className="chat-panel">
        <div className="messages">
          {messages.length === 0 && (
            <div className="empty">
              Send a financial or narrative question to start testing follow-ups.
            </div>
          )}

          {messages.map((m) => (
            <div key={m.id} className={`bubble ${m.role}`}>
              <div className="bubble-text">{m.text}</div>

              {m.role === 'user' && (
                <div className="meta">
                  <span>{m.meta.activityId}</span>
                  <span>{m.meta.userId}</span>
                  <span>{m.meta.conversationId}</span>
                </div>
              )}

              {m.role === 'assistant' && m.data && (
                <div className="assistant-footer">
                  <div className="badges">
                    <span className={`badge status-${String(m.data.status || '').toLowerCase()}`}>
                      {m.data.status || `HTTP ${m.httpStatus}`}
                    </span>
                    {m.data.routeUsed && <span className="badge">{m.data.routeUsed}</span>}
                    {m.data.operation && <span className="badge">{m.data.operation}</span>}
                    {m.data.duplicate && <span className="badge warn">DUPLICATE</span>}
                    {Array.isArray(m.data.factsUsed) && m.data.factsUsed.length > 0 && (
                      <span className="badge">{m.data.factsUsed.length} fact(s)</span>
                    )}
                    <button className="link-btn" onClick={() => toggleJson(m.id)}>
                      {expandedJson[m.id] ? 'Hide JSON' : 'Show JSON'}
                    </button>
                  </div>
                  {expandedJson[m.id] && (
                    <pre className="json-box">{JSON.stringify(m.data, null, 2)}</pre>
                  )}
                </div>
              )}
            </div>
          ))}

          {loading && <div className="bubble assistant loading">Thinking…</div>}
          {error && <div className="error-banner">{error}</div>}
          <div ref={bottomRef} />
        </div>

        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            sendMessage();
          }}
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask a question or follow-up (e.g. What about FY 2026 Q3? / Compare both)…"
            disabled={loading}
          />
          <button type="submit" className="btn primary" disabled={loading || !input.trim()}>
            Send
          </button>
        </form>
      </main>
    </div>
  );
}
