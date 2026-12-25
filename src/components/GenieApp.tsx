"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";

type UserProfile = {
  id: string;
  name: string | null;
  email: string;
  diet: string;
  allergens: string[];
  city: string;
  address: string;
  budget: number;
};

type CartItem = {
  dishId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  allergens: string[];
  etaMinutes: number;
};

type Cart = {
  empty: boolean;
  restaurant: { id: string; name: string; city: string; isOpen: boolean } | null;
  items: CartItem[];
  subtotal: number;
  deliveryFee: number;
  total: number;
  itemCount: number;
  warnings: string[];
};

type OrderView = {
  id: string;
  status: string;
  restaurant: { id: string; name: string } | null;
  total: number;
  etaMinutes: number;
  minutesRemaining: number;
  timeline: { status: string; at: string }[];
};

type ToolPart = {
  type: string;
  toolCallId?: string;
  state?: string;
  input?: unknown;
  output?: unknown;
  errorText?: string;
};

const DIETS = ["veg", "jain", "eggetarian", "nonveg"];
const ALLERGENS = ["peanut", "tree_nut", "dairy", "gluten", "soy", "egg", "shellfish"];
const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"];

/** Tool parts that change order status; the panel refreshes when they finish. */
const ORDER_TOOL_PARTS = ["tool-track_order", "tool-place_order", "tool-cancel_order"];

const TOOL_TITLES: Record<string, string> = {
  "tool-search_restaurants": "search_restaurants",
  "tool-get_menu": "get_menu",
  "tool-add_to_cart": "add_to_cart",
  "tool-view_cart": "view_cart",
  "tool-preview_order": "preview_order",
  "tool-place_order": "place_order",
  "tool-track_order": "track_order",
  "tool-cancel_order": "cancel_order",
  "tool-get_profile": "get_profile",
  "tool-update_cart_item": "update_cart_item",
};

function toolName(part: ToolPart): string {
  if (part.type === "dynamic-tool") return "tool";
  return TOOL_TITLES[part.type] ?? part.type.replace(/^tool-/, "");
}

function pretty(value: unknown): string {
  if (value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export default function GenieApp({ user: initialUser }: { user: UserProfile }) {
  const router = useRouter();
  const [user, setUser] = useState<UserProfile>(initialUser);
  const [cart, setCart] = useState<Cart | null>(null);
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [input, setInput] = useState("");
  const [editProfile, setEditProfile] = useState(false);
  const [profileDraft, setProfileDraft] = useState({
    diet: initialUser.diet,
    allergens: initialUser.allergens,
    city: initialUser.city,
    address: initialUser.address,
    budget: initialUser.budget,
  });
  const [profileMsg, setProfileMsg] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const conversationIdRef = useRef<string>(typeof crypto !== "undefined" ? crypto.randomUUID() : Math.random().toString(36).slice(2));

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/api/chat",
        body: () => ({ conversationId: conversationIdRef.current }),
      }),
    [],
  );
  const refreshSidebar = useCallback(async () => {
    try {
      const [c, o] = await Promise.all([fetch("/api/cart"), fetch("/api/orders")]);
      if (c.ok) setCart(await c.json());
      if (o.ok) {
        const data = await o.json();
        setOrders(data.orders ?? []);
      }
    } catch {
      /* ignore transient network errors */
    }
  }, []);

  const { messages, sendMessage, status, error, setMessages } = useChat({
    transport,
    onFinish: () => {
      void refreshSidebar();
    },
  });

  useEffect(() => {
    void refreshSidebar();
    const t = setInterval(() => void refreshSidebar(), 5000);
    return () => clearInterval(t);
  }, [refreshSidebar]);

  // Refresh the panel as soon as an order tool finishes, not only when the
  // stream ends, so the chat and the panel show the same status.
  const orderToolSignal = useMemo(() => {
    let signal = "";
    for (const message of messages) {
      for (const part of (message.parts ?? []) as ToolPart[]) {
        if (part.state !== "output-available") continue;
        if (!ORDER_TOOL_PARTS.includes(part.type)) continue;
        signal = `${part.type}:${part.toolCallId ?? ""}:${signal.length}`;
      }
    }
    return signal;
  }, [messages]);

  useEffect(() => {
    if (orderToolSignal) void refreshSidebar();
  }, [orderToolSignal, refreshSidebar]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, status]);

  const busy = status === "submitted" || status === "streaming";

  function submit(text?: string) {
    const value = (text ?? input).trim();
    if (!value || busy) return;
    sendMessage({ text: value });
    setInput("");
  }

  async function logout() {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
    router.refresh();
  }

  async function saveProfile() {
    setProfileMsg(null);
    const res = await fetch("/api/me", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(profileDraft),
    });
    const data = await res.json();
    if (!res.ok) {
      setProfileMsg(data?.error?.message ?? "Could not save profile.");
      return;
    }
    setUser(data.user);
    setProfileMsg("Profile saved.");
    setEditProfile(false);
  }

  function toggleAllergen(a: string) {
    setProfileDraft((d) => ({
      ...d,
      allergens: d.allergens.includes(a) ? d.allergens.filter((x) => x !== a) : [...d.allergens, a],
    }));
  }

  async function removeItem(dishId: string) {
    await fetch("/api/cart", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dishId, quantity: 0 }),
    });
    void refreshSidebar();
  }

  const quickPrompts = useMemo(
    () => [
      "Something spicy under ₹300 that arrives in 30 minutes",
      user.diet === "veg" || user.diet === "jain" ? "A light vegetarian dinner under ₹350" : "Chicken biryani for two",
      "My usual",
      "Show my cart",
    ],
    [user.diet],
  );

  const latestOrder = orders[0];

  return (
    <div className="shell">
      <section className="panel">
        <div className="panel-head">
          <div>
            <div className="brand">
              <span className="dot" /> Twiggy Genie
            </div>
            <div className="sub">Order food by chatting — safe for your diet, allergens and budget.</div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>
            <span className="profile-chip">
              {user.diet} · {user.city} · {user.allergens.length ? `no ${user.allergens.join(", ").replace(/_/g, " ")}` : "no allergies"}
            </span>
            <button className="btn btn-ghost" type="button" onClick={() => setEditProfile((v) => !v)}>
              Profile
            </button>
            <button className="btn btn-ghost" type="button" onClick={logout}>
              Log out
            </button>
          </div>
        </div>

        {editProfile && (
          <div style={{ padding: "14px 18px", borderBottom: "1px solid var(--border)" }}>
            <div className="row">
              <div className="field" style={{ marginTop: 0 }}>
                <label>Diet</label>
                <select value={profileDraft.diet} onChange={(e) => setProfileDraft({ ...profileDraft, diet: e.target.value })}>
                  {DIETS.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field" style={{ marginTop: 0 }}>
                <label>City</label>
                <select value={profileDraft.city} onChange={(e) => setProfileDraft({ ...profileDraft, city: e.target.value })}>
                  {CITIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field" style={{ marginTop: 0 }}>
                <label>Default budget (₹)</label>
                <input
                  type="number"
                  min={50}
                  step={50}
                  value={profileDraft.budget}
                  onChange={(e) => setProfileDraft({ ...profileDraft, budget: Number(e.target.value) })}
                />
              </div>
            </div>
            <div className="field">
              <label>Delivery address</label>
              <input
                value={profileDraft.address}
                onChange={(e) => setProfileDraft({ ...profileDraft, address: e.target.value })}
              />
            </div>
            <div className="field">
              <label>Allergens</label>
              <div className="chips">
                {ALLERGENS.map((a) => (
                  <button
                    type="button"
                    key={a}
                    className={`chip ${profileDraft.allergens.includes(a) ? "on" : ""}`}
                    onClick={() => toggleAllergen(a)}
                  >
                    {a.replace("_", " ")}
                  </button>
                ))}
              </div>
            </div>
            <div style={{ display: "flex", gap: 10, marginTop: 14, alignItems: "center" }}>
              <button className="btn" type="button" onClick={saveProfile}>
                Save profile
              </button>
              {profileMsg && <span style={{ fontSize: 13, color: "var(--muted)" }}>{profileMsg}</span>}
            </div>
          </div>
        )}

        <div className="messages">
          {messages.length === 0 && (
            <div className="msg assistant">
              Hi {user.name?.split(" ")[0] || "there"}! I&apos;m Genie. Tell me what you&apos;re craving — I&apos;ll find
              dishes that fit your {user.diet} diet{user.allergens.length ? ` and avoid ${user.allergens.join(", ").replace(/_/g, " ")}` : ""}, show
              you the cart and only order after you say yes.
            </div>
          )}
          {messages.map((message) => {
            const parts = (message.parts ?? []) as unknown as ToolPart[];
            const isUser = message.role === "user";
            return (
              <div key={message.id} style={{ display: "contents" }}>
                {isUser ? (
                  <div className="msg user">
                    {parts
                      .filter((p) => p.type === "text")
                      .map((p) => (p as unknown as { text: string }).text)
                      .join("")}
                  </div>
                ) : (
                  <>
                    {parts
                      .filter((p) => p.type === "text")
                      .map((p, i) => (
                        <div className="msg assistant" key={i}>
                          {(p as unknown as { text: string }).text}
                        </div>
                      ))}
                    {parts.some((p) => p.state === "output-available" || p.state === "output-error" || p.type.startsWith("tool-")) && (
                      <div className="tool-trace">
                        {parts
                          .filter((p) => p.type.startsWith("tool-") || p.type === "dynamic-tool")
                          .map((p, i) => {
                            const done = p.state === "output-available";
                            const failed = p.state === "output-error";
                            return (
                              <details className="tool-call" key={p.toolCallId ?? i} open={false}>
                                <summary>
                                  <span className="tag">{done ? "tool" : failed ? "error" : "…"}</span>
                                  {toolName(p)}
                                </summary>
                                {p.input !== undefined && (
                                  <pre>
                                    <strong>input</strong>
                                    {"\n"}
                                    {pretty(p.input)}
                                  </pre>
                                )}
                                {p.output !== undefined && (
                                  <pre>
                                    <strong>output</strong>
                                    {"\n"}
                                    {pretty(p.output)}
                                  </pre>
                                )}
                                {p.errorText && <pre>{p.errorText}</pre>}
                              </details>
                            );
                          })}
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
          {busy && <div className="typing">Genie is thinking…</div>}
          {error && (
            <div className="msg assistant" style={{ borderColor: "var(--red)", color: "var(--red)" }}>
              Something went wrong: {error.message || "request failed"}. Please try again.
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        <div className="quick">
          {quickPrompts.map((q) => (
            <button type="button" key={q} onClick={() => submit(q)} disabled={busy}>
              {q}
            </button>
          ))}
        </div>

        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="e.g. order something spicy under ₹300, no peanuts"
            disabled={busy}
            aria-label="Message Genie"
          />
          <button className="btn" type="submit" disabled={busy || !input.trim()}>
            {busy ? "…" : "Send"}
          </button>
        </form>
      </section>

      <aside className="panel">
        <div className="panel-head">
          <div>
            <strong>Your cart</strong>
            <div className="sub">Live · delivered to {user.address}</div>
          </div>
          {cart && !cart.empty && (
            <button className="btn btn-ghost" type="button" onClick={() => { setMessages([]); conversationIdRef.current = typeof crypto !== "undefined" ? crypto.randomUUID() : Math.random().toString(36).slice(2); }} title="Clear the chat transcript">
              Clear chat
            </button>
          )}
        </div>

        <div className="cart-body">
          {!cart || cart.empty ? (
            <div className="empty">Your cart is empty. Ask Genie to find something you&apos;ll like.</div>
          ) : (
            <>
              {cart.restaurant && (
                <div className="cart-rest">
                  {cart.restaurant.name}
                  {!cart.restaurant.isOpen && <span className="closed">CLOSED</span>}
                  <div className="sub" style={{ color: "var(--muted)", fontSize: 12, fontWeight: 400 }}>
                    {cart.restaurant.city}
                  </div>
                </div>
              )}
              {cart.items.map((item) => (
                <div className="cart-item" key={item.dishId}>
                  <div>
                    <div className="name">
                      {item.quantity} × {item.name}
                    </div>
                    <div className="muted">
                      ₹{item.unitPrice} each · ETA ~{item.etaMinutes} min
                      {item.allergens.length ? ` · ${item.allergens.join(", ")}` : ""}
                    </div>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                    <span>₹{item.lineTotal}</span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      style={{ padding: "2px 8px", fontSize: 11 }}
                      onClick={() => removeItem(item.dishId)}
                    >
                      remove
                    </button>
                  </div>
                </div>
              ))}
              {cart.warnings.map((w, i) => (
                <div className="warning" key={i}>
                  {w}
                </div>
              ))}
            </>
          )}

          {latestOrder && (
            <div style={{ marginTop: 18, borderTop: "1px solid var(--border)", paddingTop: 14 }}>
              <strong style={{ fontSize: 13.5 }}>Latest order</strong>
              <div className="tool-call" style={{ marginTop: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
                  <span>{latestOrder.id}</span>
                  <span style={{ color: latestOrder.status === "CANCELLED" ? "var(--red)" : latestOrder.status === "DELIVERED" ? "var(--green)" : "var(--amber)" }}>
                    {latestOrder.status.replace(/_/g, " ")}
                  </span>
                </div>
                <div style={{ color: "var(--muted)", fontSize: 12 }}>
                  {latestOrder.restaurant?.name} · ₹{latestOrder.total}
                  {latestOrder.status !== "CANCELLED" && latestOrder.status !== "DELIVERED"
                    ? ` · ~${latestOrder.minutesRemaining} min remaining`
                    : ""}
                </div>
                <div style={{ display: "flex", gap: 4, marginTop: 8, flexWrap: "wrap" }}>
                  {latestOrder.timeline.map((ev) => (
                    <span key={ev.status + ev.at} className="chip" style={{ fontSize: 10.5, padding: "3px 7px" }}>
                      {ev.status.replace(/_/g, " ")}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {cart && !cart.empty && (
          <div className="cart-summary">
            <div className="line">
              <span>Subtotal ({cart.itemCount} items)</span>
              <span>₹{cart.subtotal}</span>
            </div>
            <div className="line">
              <span>Delivery fee</span>
              <span>₹{cart.deliveryFee}</span>
            </div>
            <div className="total">
              <span>Total</span>
              <span>₹{cart.total}</span>
            </div>
            <div style={{ color: "var(--muted)", fontSize: 12 }}>
              Ask Genie to &quot;place the order&quot; — it will preview and ask for your yes first.
            </div>
          </div>
        )}
      </aside>
    </div>
  );
}
