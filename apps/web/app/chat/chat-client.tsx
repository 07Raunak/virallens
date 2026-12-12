'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  ArrowUp,
  FileText,
  LoaderCircle,
  MessageSquarePlus,
  PanelRightClose,
  X,
} from 'lucide-react';

import { apiFetch, isUnauthorized } from '../../lib/api';

type Citation = {
  chunk_id: string;
  quote: string;
  document_name: string;
  version_number: number;
  uploaded_at: string;
  page_start: number;
  page_end: number;
};

type Message = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  citations: Citation[];
  created_at: string;
};

type Conversation = {
  id: string;
  title: string | null;
  created_at: string;
  last_message?: string | null;
};

function formatDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(value));
}

function citationLabel(citation: Citation): string {
  const pages =
    citation.page_start === citation.page_end
      ? `p.${citation.page_start}`
      : `pp.${citation.page_start}-${citation.page_end}`;
  return `${citation.document_name} v${citation.version_number}, ${pages}`;
}

export default function ChatClient() {
  const router = useRouter();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [question, setQuestion] = useState('');
  const [selectedCitation, setSelectedCitation] = useState<Citation | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const endOfMessages = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    async function initialize() {
      try {
        const result = await apiFetch<{ conversations: Conversation[] }>('/conversations');
        if (!active) return;
        setConversations(result.conversations);
        if (result.conversations[0]) {
          setActiveId(result.conversations[0].id);
        } else {
          const created = await apiFetch<{ conversation: Conversation }>('/conversations', {
            method: 'POST',
            body: JSON.stringify({ title: null }),
          });
          if (!active) return;
          setConversations([created.conversation]);
          setActiveId(created.conversation.id);
        }
      } catch (reason) {
        if (isUnauthorized(reason)) {
          router.replace('/login');
          return;
        }
        setError(reason instanceof Error ? reason.message : 'Unable to load conversations.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void initialize();
    return () => {
      active = false;
    };
  }, [router]);

  useEffect(() => {
    if (!activeId) return;
    let active = true;
    void apiFetch<{ messages: Message[] }>(`/conversations/${activeId}/messages`)
      .then((result) => {
        if (active) setMessages(result.messages);
      })
      .catch((reason: unknown) => {
        if (isUnauthorized(reason)) {
          router.replace('/login');
          return;
        }
        if (active) setError(reason instanceof Error ? reason.message : 'Unable to load messages.');
      });
    return () => {
      active = false;
    };
  }, [activeId, router]);

  useEffect(() => {
    endOfMessages.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages]);

  async function startConversation() {
    setError('');
    try {
      const result = await apiFetch<{ conversation: Conversation }>('/conversations', {
        method: 'POST',
        body: JSON.stringify({ title: null }),
      });
      setConversations((current) => [result.conversation, ...current]);
      setActiveId(result.conversation.id);
      setSelectedCitation(null);
    } catch (reason) {
      if (isUnauthorized(reason)) router.replace('/login');
      else setError(reason instanceof Error ? reason.message : 'Unable to create a conversation.');
    }
  }

  async function sendQuestion(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const content = question.trim();
    if (!activeId || !content || sending) return;
    setSending(true);
    setQuestion('');
    setError('');
    const temporaryId = `local-${Date.now()}`;
    const optimistic: Message = {
      id: temporaryId,
      role: 'user',
      content,
      citations: [],
      created_at: new Date().toISOString(),
    };
    setMessages((current) => [...current, optimistic]);
    try {
      const result = await apiFetch<{
        user_message_id: string;
        message: Message;
        abstained: boolean;
      }>(`/conversations/${activeId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content }),
      });
      setMessages((current) => [
        ...current.filter((message) => message.id !== temporaryId),
        { ...optimistic, id: result.user_message_id },
        result.message,
      ]);
      setConversations((current) =>
        current.map((conversation) =>
          conversation.id === activeId ? { ...conversation, last_message: content } : conversation,
        ),
      );
    } catch (reason) {
      setMessages((current) => current.filter((message) => message.id !== temporaryId));
      setQuestion(content);
      if (isUnauthorized(reason)) router.replace('/login');
      else setError(reason instanceof Error ? reason.message : 'The question could not be sent.');
    } finally {
      setSending(false);
    }
  }

  function handleComposerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendQuestion();
    }
  }

  return (
    <main className="chat-workspace">
      <aside className="conversation-rail">
        <div className="conversation-heading">
          <div>
            <div className="eyebrow">WORKSPACE</div>
            <h1>Conversations</h1>
          </div>
          <button
            className="icon-button icon-button-small"
            type="button"
            title="New conversation"
            onClick={startConversation}
          >
            <MessageSquarePlus size={17} aria-hidden="true" />
            <span className="sr-only">New conversation</span>
          </button>
        </div>
        <button
          className="button button-secondary new-conversation"
          type="button"
          onClick={startConversation}
        >
          <MessageSquarePlus size={16} aria-hidden="true" /> New conversation
        </button>
        <div className="conversation-list">
          {conversations.map((conversation) => (
            <button
              key={conversation.id}
              type="button"
              className={`conversation-item ${activeId === conversation.id ? 'is-selected' : ''}`}
              onClick={() => {
                setActiveId(conversation.id);
                setSelectedCitation(null);
              }}
            >
              <span className="conversation-title">
                {conversation.title || conversation.last_message || 'New conversation'}
              </span>
              <span className="conversation-date">{formatDate(conversation.created_at)}</span>
            </button>
          ))}
          {loading && (
            <div className="conversation-loading">
              <LoaderCircle size={16} className="spin" /> Loading
            </div>
          )}
        </div>
      </aside>

      <section className="chat-thread" aria-label="Conversation">
        <div className="thread-header">
          <div>
            <div className="eyebrow">GROUNDED CHAT</div>
            <h2>Ask your library</h2>
          </div>
          {selectedCitation && (
            <button
              className="icon-button icon-button-small panel-close-mobile"
              type="button"
              title="Close source panel"
              onClick={() => setSelectedCitation(null)}
            >
              <PanelRightClose size={17} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="message-scroll">
          {messages.length === 0 && !loading && (
            <div className="chat-empty">
              <span className="chat-empty-mark">
                <FileText size={22} />
              </span>
              <h3>Start with a question</h3>
              <p>Answers are grounded in your ready documents.</p>
            </div>
          )}
          {messages.map((message) => {
            const isAssistant = message.role === 'assistant';
            const isAbstention =
              isAssistant && message.content === "I couldn't find this in your documents.";
            const versions = [
              ...new Map(
                message.citations.map((citation) => [
                  `${citation.document_name}:${citation.version_number}`,
                  citation,
                ]),
              ).values(),
            ];
            return (
              <article
                className={`message-row ${isAssistant ? 'message-assistant' : 'message-user'}`}
                key={message.id}
              >
                <div className="message-author">{isAssistant ? 'VL' : 'YOU'}</div>
                <div className="message-body">
                  <p className={isAbstention ? 'abstention' : 'message-content'}>
                    {message.content}
                  </p>
                  {isAssistant && versions.length > 0 && (
                    <div className="answer-provenance">
                      Answered from{' '}
                      {versions
                        .map(
                          (citation) =>
                            `version ${citation.version_number} uploaded ${formatDate(citation.uploaded_at)}`,
                        )
                        .join(' · ')}
                    </div>
                  )}
                  {isAssistant && message.citations.length > 0 && (
                    <div className="citation-list" aria-label="Sources">
                      {message.citations.map((citation, index) => (
                        <button
                          className="citation-chip"
                          type="button"
                          key={`${citation.chunk_id}-${index}`}
                          onClick={() => setSelectedCitation(citation)}
                        >
                          <FileText size={13} aria-hidden="true" /> {citationLabel(citation)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </article>
            );
          })}
          {sending && (
            <div className="assistant-thinking">
              <LoaderCircle size={16} className="spin" /> Searching your library
            </div>
          )}
          <div ref={endOfMessages} />
        </div>

        {error && (
          <div className="inline-error chat-error" role="alert">
            <X size={15} />
            {error}
          </div>
        )}
        <form className="composer" onSubmit={sendQuestion}>
          <textarea
            aria-label="Question"
            placeholder="Ask a question"
            value={question}
            rows={1}
            maxLength={10000}
            onChange={(event) => setQuestion(event.currentTarget.value)}
            onKeyDown={handleComposerKey}
          />
          <button
            className="send-button"
            type="submit"
            disabled={!question.trim() || sending || !activeId}
            title="Send question"
          >
            {sending ? <LoaderCircle size={17} className="spin" /> : <ArrowUp size={18} />}
            <span className="sr-only">Send question</span>
          </button>
        </form>
      </section>

      {selectedCitation && (
        <aside className="source-panel" aria-label="Citation source">
          <div className="source-heading">
            <div>
              <div className="eyebrow">SOURCE PASSAGE</div>
              <h2>{selectedCitation.document_name}</h2>
            </div>
            <button
              className="icon-button icon-button-small"
              type="button"
              title="Close source panel"
              onClick={() => setSelectedCitation(null)}
            >
              <X size={17} aria-hidden="true" />
              <span className="sr-only">Close source panel</span>
            </button>
          </div>
          <div className="source-metadata">
            Version {selectedCitation.version_number} · {formatDate(selectedCitation.uploaded_at)} ·
            page {selectedCitation.page_start}
          </div>
          <p className="source-quote">
            <mark>{selectedCitation.quote}</mark>
          </p>
        </aside>
      )}
    </main>
  );
}
