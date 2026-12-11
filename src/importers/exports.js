// Parsers for account data exports that the user uploads through the UI:
//  * ChatGPT  (Settings → Data controls → Export): conversations.json
//  * Claude.ai (Settings → Privacy → Export data):  conversations.json
// Both are arrays of conversations; we detect the shape per conversation.
import { textOf } from './util.js';

const iso = (t) => (t == null ? null : typeof t === 'number' ? new Date(t * 1000).toISOString() : t);

export function parseChatGPTConversation(conv) {
  // Walk from current_node up through parents to get the active branch.
  const mapping = conv.mapping || {};
  const chain = [];
  let nodeId = conv.current_node;
  const seen = new Set();
  while (nodeId && mapping[nodeId] && !seen.has(nodeId)) {
    seen.add(nodeId);
    chain.push(mapping[nodeId]);
    nodeId = mapping[nodeId].parent;
  }
  if (!chain.length) {
    // No current_node: fall back to insertion order.
    chain.push(...Object.values(mapping).reverse());
  }
  const messages = [];
  for (const node of chain.reverse()) {
    const m = node.message;
    if (!m || !m.author) continue;
    const role = m.author.role;
    if (role !== 'user' && role !== 'assistant') continue;
    if (m.metadata?.is_visually_hidden_from_conversation) continue;
    const parts = m.content?.parts ?? (m.content?.text != null ? [m.content.text] : []);
    const content = parts.map((p) => (typeof p === 'string' ? p : textOf(p))).join('\n').trim();
    if (content) messages.push({ role, content, timestamp: iso(m.create_time) });
  }
  return {
    source: 'chatgpt',
    title: conv.title || null,
    startedAt: iso(conv.create_time),
    updatedAt: iso(conv.update_time),
    messages,
  };
}

export function parseClaudeAiConversation(conv) {
  const messages = (conv.chat_messages || [])
    .map((m) => ({
      role: m.sender === 'human' ? 'user' : 'assistant',
      content: (m.text || textOf(m.content)).trim(),
      timestamp: m.created_at || null,
    }))
    .filter((m) => m.content);
  return {
    source: 'claude-ai',
    title: conv.name || null,
    startedAt: conv.created_at || null,
    updatedAt: conv.updated_at || null,
    messages,
  };
}

export function parseExportFile(data) {
  const list = Array.isArray(data) ? data : data.conversations || [data];
  return list
    .map((conv) => {
      if (conv && conv.mapping) return parseChatGPTConversation(conv);
      if (conv && conv.chat_messages) return parseClaudeAiConversation(conv);
      return null;
    })
    .filter(Boolean);
}
