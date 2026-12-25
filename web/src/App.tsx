import { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  LogOut,
  Mic,
  Package,
  Send,
  Settings,
  ShoppingBag,
  Sparkles,
  Square,
  Trash2,
  Utensils,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { api, getToken, setToken, streamChat } from "./api";
import {
  extractTrackedOrderIdsFromTrace,
  formatOrderStatusLabel,
  mergeOrderUpdate,
  ORDER_STAGES,
  reconcileOrders,
  registerTrackedOrder,
  type TrackedChatOrder,
} from "./orderTracking";
import { SpeechOutputController, VoiceInputController } from "./voice";
import type { Cart, ChatMsg, Order, PendingConfirmation, ToolTraceEntry, UserProfile } from "./types";

const QUICK_PROMPTS = [
  "order something spicy under 300 that arrives in 30 minutes, no peanuts",
  "get me a light jain lunch",
  "something nice",
  "make it two",
  "a dessert under 150",
];

function renderInlineTokens(text: string) {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length > 4) {
      return <strong key={i}>{tok.slice(2, -2)}</strong>;
    }
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length > 2) {
      return <code key={i}>{tok.slice(1, -1)}</code>;
    }
    if (tok.startsWith("*") && tok.endsWith("*") && tok.length > 2) {
      return <em key={i}>{tok.slice(1, -1)}</em>;
    }
    return tok;
  });
}

function isTableSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  return /^\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((cell) => cell.trim());
}

function getColumnAlignments(separatorLine: string): Array<"left" | "center" | "right"> {
  return splitTableRow(separatorLine).map((cell) => {
    const startsColon = cell.startsWith(":");
    const endsColon = cell.endsWith(":");
    if (startsColon && endsColon) return "center";
    if (endsColon) return "right";
    return "left";
  });
}

function renderInlineMarkdown(text: string) {
  const lines = text.split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    // Detect GFM Markdown table block (header row + separator row + 0+ body rows)
    if (
      i + 1 < lines.length &&
      lines[i].includes("|") &&
      isTableSeparatorRow(lines[i + 1])
    ) {
      const headers = splitTableRow(lines[i]);
      const aligns = getColumnAlignments(lines[i + 1]);
      const bodyRows: string[][] = [];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() !== "" && lines[j].includes("|")) {
        bodyRows.push(splitTableRow(lines[j]));
        j++;
      }

      blocks.push(
        <div key={`tbl_${i}`} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((header, colIdx) => (
                  <th key={colIdx} style={{ textAlign: aligns[colIdx] ?? "left" }}>
                    {renderInlineTokens(header)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, rowIdx) => (
                <tr key={rowIdx}>
                  {headers.map((_, colIdx) => (
                    <td key={colIdx} style={{ textAlign: aligns[colIdx] ?? "left" }}>
                      {renderInlineTokens(row[colIdx] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );

      i = j;
      continue;
    }

    const line = lines[i];
    const bulletMatch = line.match(/^\s*[-*]\s+(.*)$/);
    const content = bulletMatch ? bulletMatch[1] : line;
    const rendered = renderInlineTokens(content);
    blocks.push(
      <div key={`ln_${i}`} style={bulletMatch ? { paddingLeft: 12 } : undefined}>
        {bulletMatch ? "• " : null}
        {rendered.length > 0 && !(rendered.length === 1 && rendered[0] === "") ? rendered : "\u00A0"}
      </div>
    );
    i++;
  }

  return blocks;
}

function ToolTraceItem({ entry }: { entry: ToolTraceEntry }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="trace-item">
      <div className="trace-head" onClick={() => setOpen((o) => !o)}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span className="trace-name">{entry.tool}</span>
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>{entry.durationMs}ms</span>
          <span className={`trace-badge ${entry.ok ? "ok" : "err"}`}>{entry.ok ? "OK" : "BLOCKED"}</span>
        </span>
      </div>
      <div className="trace-summary">{entry.resultSummary}</div>
      {open && <pre className="trace-args">{JSON.stringify(entry.args, null, 2)}</pre>}
    </div>
  );
}

function ChatOrderTrackingCard({ order }: { order: Order }) {
  const currentIdx = ORDER_STAGES.indexOf(order.status as (typeof ORDER_STAGES)[number]);
  const isCancelled = order.status === "CANCELLED";
  const latestNote = order.timeline?.[order.timeline.length - 1]?.note;

  return (
    <div className={`chat-track-card ${isCancelled ? "cancelled" : ""}`} data-order-id={order.orderId}>
      <div className="chat-track-head">
        <span className="chat-track-title">
          <Package size={14} />
          <span>{order.orderId}</span>
        </span>
        <span className={`pill ${isCancelled ? "allergen" : "diet"}`}>
          {formatOrderStatusLabel(order.status)}
        </span>
      </div>
      <div className="chat-track-meta">
        <span>{order.restaurantName}</span>
        <span>·</span>
        <span>₹{order.total}</span>
        {!isCancelled && (
          <>
            <span>·</span>
            <span className="chat-track-eta">
              <Clock size={12} /> ~{order.estimatedEtaMinutes} min
            </span>
          </>
        )}
      </div>
      {!isCancelled ? (
        <div className="chat-track-steps" aria-label="Order progress">
          {ORDER_STAGES.map((st, idx) => (
            <div key={st} className={`chat-track-step ${idx <= currentIdx ? "done" : ""}`}>
              <span className="chat-track-dot" />
              <span>{formatOrderStatusLabel(st)}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="chat-track-note">{latestNote || "Order was cancelled."}</div>
      )}
      {!isCancelled && latestNote && <div className="chat-track-note">{latestNote}</div>}
    </div>
  );
}

export default function App() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authMode, setAuthMode] = useState<"login" | "signup">("login");
  const [authError, setAuthError] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [diet, setDiet] = useState("veg");
  const [allergens, setAllergens] = useState("peanut");
  const [city, setCity] = useState("Bengaluru");
  const [address, setAddress] = useState("");
  const [budget, setBudget] = useState("500");

  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [cart, setCart] = useState<Cart | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [trackedChatOrders, setTrackedChatOrders] = useState<TrackedChatOrder[]>([]);

  // WT-10: Persist chat history & tracked-order cards per signed-in user across refresh,
  // stripping pendingConfirmation so stale checkout buttons never reappear as actionable.
  const loadedChatForUserRef = useRef<string | null>(null);
  useEffect(() => {
    if (!user?.id) {
      loadedChatForUserRef.current = null;
      return;
    }
    try {
      const savedMsgs = localStorage.getItem(`twiggy_genie_chat_${user.id}`);
      if (savedMsgs) {
        const parsed = JSON.parse(savedMsgs) as ChatMsg[];
        if (Array.isArray(parsed)) {
          setMessages(parsed.map((m) => ({ ...m, pendingConfirmation: null })));
        }
      }
      const savedTracked = localStorage.getItem(`twiggy_genie_tracked_${user.id}`);
      if (savedTracked) {
        const parsed = JSON.parse(savedTracked) as TrackedChatOrder[];
        if (Array.isArray(parsed)) setTrackedChatOrders(parsed);
      }
    } catch {
      // Ignore corrupt storage entries safely
    } finally {
      loadedChatForUserRef.current = user.id;
    }
  }, [user?.id]);

  useEffect(() => {
    if (!user?.id || loadedChatForUserRef.current !== user.id) return;
    try {
      const sanitized = messages.map((m) => ({ ...m, pendingConfirmation: null }));
      localStorage.setItem(`twiggy_genie_chat_${user.id}`, JSON.stringify(sanitized.slice(-60)));
    } catch {
      // Ignore quota errors
    }
  }, [user?.id, messages]);

  useEffect(() => {
    if (!user?.id || loadedChatForUserRef.current !== user.id) return;
    try {
      localStorage.setItem(`twiggy_genie_tracked_${user.id}`, JSON.stringify(trackedChatOrders.slice(-30)));
    } catch {
      // Ignore quota errors
    }
  }, [user?.id, trackedChatOrders]);
  const [sideTab, setSideTab] = useState<"cart" | "orders">("cart");
  const [profileOpen, setProfileOpen] = useState(false);
  const [secondConfirmedIds, setSecondConfirmedIds] = useState<Record<string, boolean>>({});
  const [voiceListening, setVoiceListening] = useState(false);
  const [voiceInterim, setVoiceInterim] = useState("");
  const [voiceError, setVoiceError] = useState("");
  const [voiceReplyEnabled, setVoiceReplyEnabled] = useState(false);
  const [speakingReply, setSpeakingReply] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeTurnRef = useRef<{
    turnId: string;
    assistantId: string;
    controller: AbortController;
  } | null>(null);
  const voiceInputRef = useRef<VoiceInputController | null>(null);
  const speechOutputRef = useRef<SpeechOutputController | null>(null);

  if (!speechOutputRef.current) {
    speechOutputRef.current = new SpeechOutputController({
      lang: "en-IN",
      isMicActive: () => voiceInputRef.current?.isListening() ?? false,
      onSpeakingChange: (speaking) => setSpeakingReply(speaking),
    });
  }

  if (!voiceInputRef.current) {
    voiceInputRef.current = new VoiceInputController({
      lang: "en-IN",
      onBeforeStart: () => {
        speechOutputRef.current?.stop();
      },
      onListeningChange: (listening) => setVoiceListening(listening),
      onInterim: (text) => setVoiceInterim(text),
      onFinalTranscript: (mergedDraft) => {
        setInput(mergedDraft);
        requestAnimationFrame(() => inputRef.current?.focus());
      },
      onDraftRestore: (draft) => {
        setInput(draft);
        requestAnimationFrame(() => inputRef.current?.focus());
      },
      onError: (msg) => setVoiceError(msg),
    });
  }

  useEffect(() => {
    return () => {
      voiceInputRef.current?.cancel();
      speechOutputRef.current?.stop();
    };
  }, []);

  useEffect(() => {
    const token = getToken();
    if (!token) {
      setAuthLoading(false);
      return;
    }
    api
      .me()
      .then((res) => {
        setUser(res.user);
        return Promise.all([api.getCart(), api.listOrders()]);
      })
      .then(([cartRes, ordRes]) => {
        setCart(cartRes.cart);
        setOrders(ordRes.orders);
      })
      .catch(() => {
        setToken(null);
        setUser(null);
      })
      .finally(() => setAuthLoading(false));
  }, []);

  // G3: live SSE order status stream (shared state for chat + Orders panel)
  useEffect(() => {
    if (!user) return;
    const token = getToken();
    if (!token) return;
    let active = true;
    const es = new EventSource(`/api/orders/stream/live?token=${encodeURIComponent(token)}`);

    // Reconcile with server snapshot on initial open and every reconnect so missed events catch up.
    es.onopen = () => {
      void api
        .listOrders()
        .then((res) => {
          if (!active) return;
          setOrders((prev) => reconcileOrders(prev, res.orders));
        })
        .catch(() => {
          // ignore transient reconnect sync errors
        });
    };

    es.addEventListener("order", (evt) => {
      if (!active) return;
      try {
        const updated = JSON.parse((evt as MessageEvent).data) as Order;
        setOrders((prev) => mergeOrderUpdate(prev, updated));
      } catch {
        // ignore malformed event
      }
    });
    return () => {
      active = false;
      es.close();
    };
  }, [user]);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, sending]);

  async function refreshSideData() {
    const [cartRes, ordRes] = await Promise.all([api.getCart(), api.listOrders()]);
    setCart(cartRes.cart);
    setOrders((prev) => reconcileOrders(prev, ordRes.orders));
  }

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setAuthError("");
    try {
      const res =
        authMode === "login"
          ? await api.login(email, password)
          : await api.signup({
              email,
              password,
              name,
              diet,
              allergens: allergens
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean),
              city,
              address,
              budget: Number(budget) || 500,
            });
      setToken(res.token);
      setMessages([]);
      setTrackedChatOrders([]);
      setOrders([]);
      setSecondConfirmedIds({});
      setUser(res.user);
      await refreshSideData();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Authentication failed");
    }
  }

  async function handleDemoLogin(demoEmail: string) {
    setAuthError("");
    try {
      const res = await api.login(demoEmail, "Password123!");
      setToken(res.token);
      setMessages([]);
      setTrackedChatOrders([]);
      setOrders([]);
      setSecondConfirmedIds({});
      setUser(res.user);
      await refreshSideData();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Demo login failed");
    }
  }

  function handleLogout() {
    voiceInputRef.current?.cancel();
    speechOutputRef.current?.reset();
    setVoiceError("");
    setVoiceInterim("");
    setVoiceListening(false);
    setSpeakingReply(false);
    setVoiceReplyEnabled(false);
    if (activeTurnRef.current) {
      const { turnId, controller } = activeTurnRef.current;
      activeTurnRef.current = null;
      controller.abort();
      void api.stopChat(turnId).catch(() => {});
    }
    setToken(null);
    setUser(null);
    setMessages([]);
    setCart(null);
    setOrders([]);
    setTrackedChatOrders([]);
    setSecondConfirmedIds({});
    setSending(false);
  }

  function handleToggleVoiceReply() {
    const next = !voiceReplyEnabled;
    setVoiceReplyEnabled(next);
    speechOutputRef.current?.setEnabled(next);
  }

  function handleStartMic() {
    setVoiceError("");
    speechOutputRef.current?.stop();
    voiceInputRef.current?.start(input);
  }

  function handleStopMic() {
    voiceInputRef.current?.stop();
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function handleCancelMic() {
    voiceInputRef.current?.cancel();
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function applyStoppedOutcome(
    assistantId: string,
    committedOrderIds: string[],
    rolledBack: boolean
  ) {
    if (committedOrderIds.length > 0) {
      setTrackedChatOrders((prev) =>
        committedOrderIds.reduce((acc, id) => registerTrackedOrder(acc, id, assistantId), prev)
      );
      setSideTab("orders");
    }
    const text =
      committedOrderIds.length > 0
        ? `Stopped. Note: Order ${committedOrderIds.map((id) => `\`${id}\``).join(", ")} had already been placed before stopping — you can cancel it from the Orders panel.`
        : rolledBack
          ? "Stopped — changes from this turn were reverted."
          : "Stopped.";
    setMessages((prev) =>
      prev.map((m) =>
        m.id === assistantId
          ? { ...m, content: text, pendingConfirmation: null, toolTrace: [] }
          : m
      )
    );
    setSending(false);
    inputRef.current?.focus();
  }

  async function handleStop() {
    const active = activeTurnRef.current;
    if (!active) return;
    activeTurnRef.current = null;
    active.controller.abort();
    try {
      const res = await api.stopChat(active.turnId);
      setCart(res.cart);
      setOrders((prev) => reconcileOrders(prev, res.orders));
      applyStoppedOutcome(active.assistantId, res.committedOrderIds ?? [], res.rolledBack);
    } catch {
      applyStoppedOutcome(active.assistantId, [], false);
    }
  }

  async function sendMessage(text: string) {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setInput("");
    setSending(true);
    // Keep cursor inside input box for rapid follow-up typing
    requestAnimationFrame(() => inputRef.current?.focus());

    const userMsg: ChatMsg = { id: `u_${Date.now()}`, role: "user", content: trimmed };
    const assistantId = `a_${Date.now()}`;
    const turnId = `turn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const controller = new AbortController();
    activeTurnRef.current = { turnId, assistantId, controller };

    const assistantMsg: ChatMsg = {
      id: assistantId,
      role: "assistant",
      content: "",
      toolTrace: [],
    };
    const nextHistory = [...messages, userMsg];
    setMessages([...nextHistory, assistantMsg]);

    await streamChat(
      nextHistory,
      {
        onStart: (serverTurnId) => {
          if (activeTurnRef.current?.assistantId === assistantId) {
            activeTurnRef.current.turnId = serverTurnId;
          }
        },
        onTool: (trace) => {
          if (activeTurnRef.current?.assistantId !== assistantId) return;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId ? { ...m, toolTrace: [...(m.toolTrace ?? []), trace] } : m
            )
          );
        },
        onToken: (chunk) => {
          if (activeTurnRef.current?.assistantId !== assistantId) return;
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, content: m.content + chunk } : m))
          );
        },
        onStopped: (payload) => {
          if (activeTurnRef.current?.assistantId === assistantId) {
            activeTurnRef.current = null;
          }
          setCart(payload.cart);
          setOrders((prev) => reconcileOrders(prev, payload.orders));
          applyStoppedOutcome(assistantId, payload.committedOrderIds ?? [], payload.rolledBack);
        },
        onDone: (payload) => {
          if (activeTurnRef.current?.assistantId === assistantId) {
            activeTurnRef.current = null;
          }
          const orderPlacedInTurn = payload.toolTrace.some((t) => t.tool === "place_order" && t.ok);
          const cartChangedInTurn = payload.toolTrace.some((t) => t.tool === "add_to_cart" && t.ok);
          const previewedInTurn = payload.toolTrace.some((t) => t.tool === "preview_order" && t.ok);
          const userDeclined = /^(no|nope|cancel|stop|wait|don'?t(\s+place(\s+it)?)?|not\s+yet|hold\s+on)\b/i.test(
            trimmed
          );
          const clearPreviousConfirm =
            orderPlacedInTurn ||
            cartChangedInTurn ||
            previewedInTurn ||
            userDeclined ||
            Boolean(payload.pendingConfirmation);

          setMessages((prev) =>
            prev.map((m) => {
              if (m.id === assistantId) {
                return {
                  ...m,
                  content: payload.reply,
                  toolTrace: payload.toolTrace,
                  pendingConfirmation:
                    orderPlacedInTurn || userDeclined ? null : (payload.pendingConfirmation ?? null),
                };
              }
              if (clearPreviousConfirm && m.pendingConfirmation) {
                return { ...m, pendingConfirmation: null };
              }
              return m;
            })
          );
          if (
            payload.pendingConfirmation?.requiresSecondConfirmation &&
            payload.pendingConfirmation.secondConfirmationAckRequired
          ) {
            void api
              .ackSecondConfirmation(
                payload.pendingConfirmation.confirmationId,
                payload.pendingConfirmation.approvalStage ?? 1
              )
              .catch(() => {});
          }
          setCart(payload.cart);
          const trackedIds = extractTrackedOrderIdsFromTrace(payload.toolTrace);
          if (trackedIds.length > 0) {
            setTrackedChatOrders((prev) =>
              trackedIds.reduce((acc, id) => registerTrackedOrder(acc, id, assistantId), prev)
            );
            void api
              .listOrders()
              .then((r) => setOrders((prev) => reconcileOrders(prev, r.orders)))
              .catch(() => {});
          }
          if (orderPlacedInTurn) {
            setSideTab("orders");
          }
          // Speak final completed reply ONCE (never partial tokens, traces, or SSE tracking updates)
          speechOutputRef.current?.speakTurn(payload.turnId ?? assistantId, payload.reply);
          setSending(false);
          inputRef.current?.focus();
        },
        onError: (errMsg) => {
          if (activeTurnRef.current?.assistantId === assistantId) {
            activeTurnRef.current = null;
          }
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, content: `Error: ${errMsg}` } : m))
          );
          setSending(false);
          inputRef.current?.focus();
        },
      },
      { signal: controller.signal, turnId }
    );
  }

  async function handleConfirmOrder(conf: PendingConfirmation) {
    if (conf.requiresSecondConfirmation && !secondConfirmedIds[conf.confirmationId]) {
      setSecondConfirmedIds((prev) => ({ ...prev, [conf.confirmationId]: true }));
      void api.ackSecondConfirmation(conf.confirmationId, conf.approvalStage ?? 1).catch(() => {});
      return;
    }
    try {
      const res = await api.placeOrder(
        conf.confirmationId,
        conf.requiresSecondConfirmation ? conf.secondConfirmationId : undefined
      );
      const msgId = `sys_${Date.now()}`;
      setOrders((prev) => mergeOrderUpdate(prev, res.order));
      setTrackedChatOrders((prev) => registerTrackedOrder(prev, res.order.orderId, msgId));
      setMessages((prev) => [
        ...prev.map((m) => ({ ...m, pendingConfirmation: null })),
        {
          id: msgId,
          role: "assistant",
          content: `✅ ${res.message}`,
        },
      ]);
      await refreshSideData();
      setSideTab("orders");
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `err_${Date.now()}`,
          role: "assistant",
          content: `Could not place order: ${err instanceof Error ? err.message : String(err)}`,
        },
      ]);
    }
  }

  async function handleCheckoutFromCart() {
    try {
      const preview = await api.previewOrder();
      setMessages((prev) => [
        ...prev.map((m) => ({ ...m, pendingConfirmation: null })),
        {
          id: `prev_${Date.now()}`,
          role: "assistant",
          content: `Here is your order preview for ₹${preview.total} (ETA ~${preview.estimated_eta_minutes} min) delivering to ${preview.delivery_address}. Confirm below to place the order.`,
          pendingConfirmation: {
            confirmationId: preview.confirmation_id,
            secondConfirmationId: preview.second_confirmation_id,
            requiresSecondConfirmation: preview.requires_second_confirmation,
            total: preview.total,
          },
        },
      ]);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Could not preview order");
    }
  }

  if (authLoading) {
    return (
      <div className="auth-wrap">
        <div className="auth-card">Loading Twiggy Genie…</div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="auth-wrap">
        <div className="auth-card">
          <div className="brand">
            <span className="brand-badge">
              <Utensils size={20} />
            </span>
            Twiggy Genie
          </div>
          <p className="auth-sub">AI-powered food ordering with strict diet, allergen & budget guardrails.</p>

          <div className="tabs">
            <button
              className={`tab-btn ${authMode === "login" ? "active" : ""}`}
              onClick={() => setAuthMode("login")}
            >
              Sign in
            </button>
            <button
              className={`tab-btn ${authMode === "signup" ? "active" : ""}`}
              onClick={() => setAuthMode("signup")}
            >
              Create account
            </button>
          </div>

          {authError && <div className="alert-err">{authError}</div>}

          <form onSubmit={handleAuthSubmit}>
            {authMode === "signup" && (
              <div className="field">
                <label>Full name</label>
                <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="Your name" />
              </div>
            )}
            <div className="field">
              <label>Email</label>
              <input
                required
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
              />
            </div>
            <div className="field">
              <label>Password</label>
              <input
                required
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
              />
            </div>

            {authMode === "signup" && (
              <>
                <div className="field-row">
                  <div className="field">
                    <label>Diet</label>
                    <select value={diet} onChange={(e) => setDiet(e.target.value)}>
                      <option value="veg">Veg</option>
                      <option value="jain">Jain</option>
                      <option value="eggetarian">Eggetarian</option>
                      <option value="nonveg">Non-veg</option>
                    </select>
                  </div>
                  <div className="field">
                    <label>City</label>
                    <select value={city} onChange={(e) => setCity(e.target.value)}>
                      <option>Bengaluru</option>
                      <option>Mumbai</option>
                      <option>Delhi</option>
                      <option>Hyderabad</option>
                      <option>Chennai</option>
                      <option>Pune</option>
                    </select>
                  </div>
                </div>
                <div className="field-row">
                  <div className="field">
                    <label>Allergens (comma-sep)</label>
                    <input value={allergens} onChange={(e) => setAllergens(e.target.value)} placeholder="peanut, dairy" />
                  </div>
                  <div className="field">
                    <label>Budget (₹)</label>
                    <input type="number" value={budget} onChange={(e) => setBudget(e.target.value)} />
                  </div>
                </div>
                <div className="field">
                  <label>Delivery address</label>
                  <input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Optional street address" />
                </div>
              </>
            )}

            <button className="btn-primary" type="submit">
              {authMode === "login" ? "Sign in" : "Create account"}
            </button>
          </form>

          <div className="demo-box">
            <p>Quick demo accounts (password: <code>Password123!</code>)</p>
            <div className="demo-btns">
              <button className="btn-ghost" onClick={() => handleDemoLogin("demo.veg@twiggy.app")}>
                Veg · Bengaluru
              </button>
              <button className="btn-ghost" onClick={() => handleDemoLogin("demo.jain@twiggy.app")}>
                Jain · Mumbai
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-badge">
            <Utensils size={18} />
          </span>
          Twiggy Genie
        </div>
        <div className="topbar-meta">
          <span className="pill">{user.city}</span>
          <span className="pill diet">{user.diet.toUpperCase()}</span>
          {user.allergens.length > 0 && (
            <span className="pill allergen">No {user.allergens.join(", ")}</span>
          )}
          <span className="pill">Budget ₹{user.budget}</span>
          <button
            type="button"
            className={`btn-ghost ${voiceReplyEnabled ? "voice-toggle-on" : ""}`}
            onClick={handleToggleVoiceReply}
            aria-pressed={voiceReplyEnabled}
            title="Read final replies aloud"
          >
            {voiceReplyEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
            {voiceReplyEnabled ? "Read replies aloud: On" : "Read replies aloud"}
          </button>
          {speakingReply && (
            <button
              type="button"
              className="btn-ghost voice-stop-speaking"
              onClick={() => speechOutputRef.current?.stop()}
              aria-label="Stop speaking"
              title="Stop speaking"
            >
              <Square size={12} fill="currentColor" /> Stop speaking
            </button>
          )}
          <button className="btn-ghost" onClick={() => setProfileOpen(true)}>
            <Settings size={14} /> Profile
          </button>
          <button className="btn-ghost" onClick={handleLogout} aria-label="Sign out" title="Sign out">
            <LogOut size={14} />
          </button>
        </div>
      </header>

      <div className="workspace">
        <main className="chat-pane">
          <div className="chat-scroll" ref={scrollRef}>
            {messages.length === 0 && (
              <div className="welcome-box">
                <h2 style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <Sparkles size={18} color="#ea580c" /> Hi {user.name.split(" ")[0]}, what are you craving?
                </h2>
                <p>
                  Genie searches live restaurants, enforces your diet and allergen profile in code, previews every
                  order, and streams its MCP tool calls below each reply.
                </p>
                <div className="chips">
                  {QUICK_PROMPTS.map((q) => (
                    <button key={q} className="chip" onClick={() => sendMessage(q)}>
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((m) => (
              <div key={m.id} className={`msg-row ${m.role}`}>
                {m.toolTrace && m.toolTrace.length > 0 && (
                  <div className="trace-list">
                    {m.toolTrace.map((t, i) => (
                      <ToolTraceItem key={`${m.id}_t_${i}`} entry={t} />
                    ))}
                  </div>
                )}

                <div className="bubble">
                  {m.content ? renderInlineMarkdown(m.content) : sending ? "Thinking…" : ""}
                </div>

                {m.pendingConfirmation && (
                  <div className="confirm-card">
                    <strong>
                      {m.pendingConfirmation.requiresSecondConfirmation
                        ? `High-value order confirmation (₹${m.pendingConfirmation.total})`
                        : `Ready to place order (₹${m.pendingConfirmation.total})`}
                    </strong>
                    <span>
                      Confirmation ID: <code>{m.pendingConfirmation.confirmationId}</code>
                    </span>
                    <div className="confirm-actions">
                      <button
                        className="btn-primary"
                        style={{ width: "auto" }}
                        onClick={() => handleConfirmOrder(m.pendingConfirmation!)}
                      >
                        <CheckCircle2 size={15} />
                        {m.pendingConfirmation.requiresSecondConfirmation &&
                        !secondConfirmedIds[m.pendingConfirmation.confirmationId]
                          ? "Confirm high-value order (1/2)"
                          : "Place order now"}
                      </button>
                    </div>
                  </div>
                )}

                {trackedChatOrders
                  .filter((entry) => entry.anchorMsgId === m.id)
                  .map((entry) => {
                    const liveOrder = orders.find((o) => o.orderId === entry.orderId);
                    return liveOrder ? (
                      <ChatOrderTrackingCard key={entry.orderId} order={liveOrder} />
                    ) : null;
                  })}
              </div>
            ))}
          </div>

          {(voiceListening || voiceInterim || voiceError) && (
            <div className="voice-status-bar" role="status" aria-live="polite">
              {voiceListening && (
                <div className="voice-listening-row">
                  <span className="voice-dot" aria-hidden="true" />
                  <span>
                    <strong>Listening…</strong>{" "}
                    {voiceInterim ? `“${voiceInterim}”` : "Speak your order (review before sending)."}
                  </span>
                  <div className="voice-status-actions">
                    <button
                      type="button"
                      className="btn-ghost voice-mini-btn"
                      onClick={handleStopMic}
                      aria-label="Stop listening"
                    >
                      Done
                    </button>
                    <button
                      type="button"
                      className="btn-ghost voice-mini-btn"
                      onClick={handleCancelMic}
                      aria-label="Cancel voice input"
                    >
                      <X size={12} /> Cancel
                    </button>
                  </div>
                </div>
              )}
              {!voiceListening && voiceError && <div className="voice-error-text">{voiceError}</div>}
            </div>
          )}

          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              if (voiceListening) handleStopMic();
              sendMessage(input);
            }}
          >
            <button
              type="button"
              className={`btn-mic ${voiceListening ? "listening" : ""}`}
              onClick={voiceListening ? handleStopMic : handleStartMic}
              aria-label={voiceListening ? "Stop voice input" : "Start voice input"}
              aria-pressed={voiceListening}
              title={
                voiceInputRef.current?.isSupported()
                  ? voiceListening
                    ? "Stop listening (transcript stays editable)"
                    : "Start voice input (en-IN)"
                  : "Voice input not supported in this browser"
              }
            >
              <Mic size={16} />
              <span>{voiceListening ? "Listening" : "Mic"}</span>
            </button>
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={
                sending
                  ? "Genie is replying… you can keep typing or click Stop"
                  : "Try: spicy veg meal under ₹300 in 30 min, no peanuts…"
              }
            />
            {sending ? (
              <button
                className="btn-stop"
                style={{ width: "auto" }}
                type="button"
                onClick={handleStop}
                aria-label="Stop response"
              >
                <Square size={13} fill="currentColor" /> Stop
              </button>
            ) : (
              <button className="btn-primary" style={{ width: "auto" }} type="submit">
                <Send size={15} /> Send
              </button>
            )}
          </form>
        </main>

        <aside className="side-pane">
          <div className="side-tabs">
            <button
              className={`side-tab ${sideTab === "cart" ? "active" : ""}`}
              onClick={() => setSideTab("cart")}
            >
              <ShoppingBag size={14} style={{ verticalAlign: "middle", marginRight: 5 }} />
              Cart ({cart?.items.reduce((s, i) => s + i.quantity, 0) ?? 0})
            </button>
            <button
              className={`side-tab ${sideTab === "orders" ? "active" : ""}`}
              onClick={() => setSideTab("orders")}
            >
              <Package size={14} style={{ verticalAlign: "middle", marginRight: 5 }} />
              Orders ({orders.length})
            </button>
          </div>

          <div className="side-body">
            {sideTab === "cart" ? (
              !cart || cart.items.length === 0 ? (
                <div className="empty-state">Your cart is empty. Ask Genie to add a dish!</div>
              ) : (
                <>
                  <div className="cart-rest">
                    <span>{cart.restaurantName}</span>
                    <button
                      className="btn-ghost"
                      style={{ padding: "4px 8px", fontSize: 11 }}
                      onClick={() =>
                        api.clearCart().then((r) => {
                          setCart(r.cart);
                          setMessages((prev) => prev.map((m) => ({ ...m, pendingConfirmation: null })));
                        })
                      }
                    >
                      <Trash2 size={12} /> Clear
                    </button>
                  </div>

                  {cart.items.map((item) => (
                    <div key={item.dishId} className="cart-item">
                      <div className="cart-item-top">
                        <span>{item.dishName}</span>
                        <span>₹{item.lineTotal}</span>
                      </div>
                      <div className="cart-item-meta">
                        {item.vegType.toUpperCase()} · spice {item.spiceLevel}/5 · ~{item.etaMinutes} min
                      </div>
                      <div className="qty-bar">
                        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>₹{item.unitPrice} each</span>
                        <div className="qty-controls">
                          <button
                            onClick={() =>
                              api
                                .updateCartItem(item.dishId, item.quantity - 1)
                                .then((r) => {
                                  setCart(r.cart);
                                  setMessages((prev) => prev.map((m) => ({ ...m, pendingConfirmation: null })));
                                })
                                .catch((err) => alert(err instanceof Error ? err.message : "Could not update quantity"))
                            }
                          >
                            −
                          </button>
                          <span style={{ fontSize: 13, fontWeight: 600 }}>{item.quantity}</span>
                          <button
                            onClick={() =>
                              api
                                .updateCartItem(item.dishId, item.quantity + 1)
                                .then((r) => {
                                  setCart(r.cart);
                                  setMessages((prev) => prev.map((m) => ({ ...m, pendingConfirmation: null })));
                                })
                                .catch((err) => alert(err instanceof Error ? err.message : "Could not update quantity"))
                            }
                          >
                            +
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}

                  <div className="totals-box">
                    <div className="total-row">
                      <span>Subtotal</span>
                      <span>₹{cart.subtotal}</span>
                    </div>
                    <div className="total-row">
                      <span>Tax (5%)</span>
                      <span>₹{cart.tax}</span>
                    </div>
                    <div className="total-row">
                      <span>Delivery</span>
                      <span>{cart.deliveryFee === 0 ? "FREE" : `₹${cart.deliveryFee}`}</span>
                    </div>
                    <div className="total-row">
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <Clock size={12} /> ETA
                      </span>
                      <span>~{cart.estimatedEtaMinutes} min</span>
                    </div>
                    <div className="total-row grand">
                      <span>Total</span>
                      <span>₹{cart.total}</span>
                    </div>
                  </div>

                  <button
                    className="btn-primary"
                    style={{ marginTop: 12 }}
                    onClick={handleCheckoutFromCart}
                  >
                    Preview & Confirm Order
                  </button>
                </>
              )
            ) : orders.length === 0 ? (
              <div className="empty-state">No orders yet. Live tracking will appear here once placed.</div>
            ) : (
              orders.map((order) => {
                const currentIdx = ORDER_STAGES.indexOf(order.status);
                const isCancelled = order.status === "CANCELLED";
                return (
                  <div key={order.orderId} className="order-card">
                    <div className="order-head">
                      <span>{order.orderId}</span>
                      <span className={`pill ${isCancelled ? "allergen" : "diet"}`}>
                        {formatOrderStatusLabel(order.status)}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 4 }}>
                      {order.restaurantName} · ₹{order.total} · ~{order.estimatedEtaMinutes} min
                    </div>

                    {!isCancelled && (
                      <div className="status-steps">
                        {ORDER_STAGES.map((st, idx) => (
                          <div key={st} className={`status-step ${idx <= currentIdx ? "done" : ""}`}>
                            <span>{idx <= currentIdx ? "●" : "○"}</span>
                            <span>{st.replace(/_/g, " ")}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {!isCancelled && order.status !== "DELIVERED" && (
                      <button
                        className="btn-ghost"
                        style={{ marginTop: 10, width: "100%", justifyContent: "center" }}
                        onClick={() => api.cancelOrder(order.orderId).then(() => refreshSideData())}
                      >
                        Cancel order
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </aside>
      </div>

      {profileOpen && (
        <ProfileModal
          user={user}
          onClose={() => setProfileOpen(false)}
          onSaved={(updated) => {
            setUser(updated);
            setProfileOpen(false);
            void refreshSideData();
          }}
        />
      )}
    </div>
  );
}

function ProfileModal({
  user,
  onClose,
  onSaved,
}: {
  user: UserProfile;
  onClose: () => void;
  onSaved: (u: UserProfile) => void;
}) {
  const [diet, setDiet] = useState(user.diet);
  const [city, setCity] = useState(user.city);
  const [address, setAddress] = useState(user.address);
  const [allergens, setAllergens] = useState(user.allergens.join(", "));
  const [budget, setBudget] = useState(String(user.budget));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaveError("");
    if (!address.trim()) {
      setSaveError("Delivery address cannot be empty.");
      return;
    }
    setSaving(true);
    try {
      const res = await api.updateProfile({
        diet,
        city,
        address: address.trim(),
        allergens: allergens
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        budget: Number(budget) || 500,
      });
      onSaved(res.user);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Could not save profile.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <h3 style={{ marginBottom: 14 }}>Dietary Profile & Address</h3>
        {saveError && <div className="alert-err">{saveError}</div>}
        <form onSubmit={save}>
          <div className="field-row">
            <div className="field">
              <label>Diet</label>
              <select value={diet} onChange={(e) => setDiet(e.target.value as UserProfile["diet"])}>
                <option value="veg">Veg</option>
                <option value="jain">Jain</option>
                <option value="eggetarian">Eggetarian</option>
                <option value="nonveg">Non-veg</option>
              </select>
            </div>
            <div className="field">
              <label>City</label>
              <select value={city} onChange={(e) => setCity(e.target.value)}>
                <option>Bengaluru</option>
                <option>Mumbai</option>
                <option>Delhi</option>
                <option>Hyderabad</option>
                <option>Chennai</option>
                <option>Pune</option>
              </select>
            </div>
          </div>
          <div className="field">
            <label>Allergens (comma-separated)</label>
            <input value={allergens} onChange={(e) => setAllergens(e.target.value)} />
          </div>
          <div className="field-row">
            <div className="field">
              <label>Default budget (₹)</label>
              <input type="number" value={budget} onChange={(e) => setBudget(e.target.value)} />
            </div>
            <div className="field">
              <label>Address</label>
              <input required value={address} onChange={(e) => setAddress(e.target.value)} />
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <button type="button" className="btn-ghost" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn-primary" disabled={saving}>
              {saving ? "Saving…" : "Save changes"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
