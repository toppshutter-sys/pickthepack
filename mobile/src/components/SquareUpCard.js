import React, { useEffect, useState } from "react";
import { View, Text, TextInput, TouchableOpacity, StyleSheet } from "react-native";
import * as Clipboard from "expo-clipboard";
import Card from "./Card";
import { colors } from "../theme";
import { PENNY_PINCH_ENABLED } from "../features";

const TOUCH_PAD = { top: 10, bottom: 10, left: 10, right: 10 };

function money(n) {
  return `${Number.isInteger(n) ? n : n.toFixed(2)}`;
}

/**
 * The end-of-hand card, docked in its own strip at the top of the game
 * screen — the table scrolls in the space BELOW it, so it never covers
 * anything. It gathers everything about the hand that just ended in one
 * place:
 *
 *   - who won and how (replaces the old "Winner!" banner), with the
 *     winning cards face up for everyone to see: the dealt hand for an
 *     instant win, or only the final winning match (the winner's card
 *     next to the table card it matched) for a match-out win
 *   - the winner's Penny Pinch (tap to copy), or your own if you won
 *   - what you owe ("I've sent it"), or who owes you ("Got it")
 *   - the next-hand controls: Leave, and Deal next hand (winner) or
 *     I'm in (everyone else) — passed in as `nextHand`
 *
 * On the dealer's-card recast screen `nextHand` is null (that screen has
 * its own Recast button), so the card only shows while payments are open.
 * ▴ shrinks it to a one-line pill; tap the pill to open it again.
 * Payments are self-reported and never block anything: the winner deals
 * whenever the table's ready.
 */
export default function SquareUpCard({ players, you, settlement, busy, onMark, onSetHandle, nextHand }) {
  const me = players[you];
  const myName = (me && me.name) || "";
  const myHandle = (me && me.paymentHandle) || "";
  const entries = (settlement || []).map((e, index) => ({ ...e, index }));

  const payees = [...new Set(entries.map((e) => e.to))];
  const myOpenDebts = entries.filter((e) => e.from === myName && !e.received);
  const owedToMe = entries.filter((e) => e.to === myName);
  const doneCount = entries.filter((e) => e.received).length;
  const allSquared = entries.length > 0 && doneCount === entries.length;
  const iAmWinner = nextHand ? nextHand.iAmWinner : owedToMe.length > 0;
  const winnerNames = nextHand ? nextHand.winnerNames : payees.join(" & ");

  const [minimized, setMinimized] = useState(false);
  const [copied, setCopied] = useState(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(myHandle);

  // A new hand's result opens the card again.
  const resultKey = `${winnerNames}|${entries.length}`;
  useEffect(() => {
    setMinimized(false);
  }, [resultKey]);

  // Recast screen: only while there are payments still open.
  if (!nextHand && (entries.length === 0 || allSquared)) return null;

  const handleFor = (name) => {
    const p = players.find((x) => x.name === name);
    return (p && p.paymentHandle) || "";
  };

  async function copy(text, key) {
    try {
      await Clipboard.setStringAsync(text);
      setCopied(key);
      setTimeout(() => setCopied((k) => (k === key ? null : k)), 1500);
    } catch {
      // ignore — the handle is still on screen to read off
    }
  }

  async function saveHandle() {
    if (await onSetHandle(draft.trim())) setEditing(false);
  }

  const summary =
    entries.length === 0 ? null : allSquared ? "✓ Everyone's squared up" : `${doneCount} of ${entries.length} squared up`;

  if (minimized) {
    const label = myOpenDebts.length
      ? `Square up: ${myOpenDebts.map((e) => `${e.to} ${money(e.amount)}`).join(", ")}`
      : iAmWinner && nextHand
      ? `🏆 You won${summary ? ` · ${summary}` : ""}`
      : `🏆 ${winnerNames} won${summary ? ` · ${summary}` : ""}`;
    return (
      <View style={styles.dock}>
        <TouchableOpacity onPress={() => setMinimized(false)} activeOpacity={0.85} style={[styles.solid, styles.pill]}>
          <Text style={styles.pillText} numberOfLines={1}>
            {label}
          </Text>
          <Text style={styles.chevron}>▾</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const showPayments = entries.length > 0 && !allSquared;
  const otherPayees = payees.filter((w) => w !== myName);

  return (
    <View style={styles.dock}>
      <View style={[styles.solid, styles.card]}>
        <View style={styles.headerRow}>
          <View style={styles.titleCol}>
            <Text style={styles.title} numberOfLines={1}>
              {iAmWinner ? "🏆 You won" : `🏆 ${winnerNames} won`}
            </Text>
            {nextHand && nextHand.subtitle ? <Text style={styles.subtitle}>{nextHand.subtitle}</Text> : null}
          </View>
          <TouchableOpacity onPress={() => setMinimized(true)} hitSlop={TOUCH_PAD} activeOpacity={0.7}>
            <Text style={styles.chevron}>▴</Text>
          </TouchableOpacity>
        </View>

        {/* The winning cards, face up for the whole table (each winner's on a split pot). */}
        {nextHand && nextHand.winningHands && nextHand.winningHands.some((w) => w.cards.length > 0) && (
          <View style={styles.winningWrap}>
            {nextHand.winningHands.map((w) =>
              w.target ? (
                <View key={w.name} style={styles.matchRow}>
                  <View style={styles.winningHand}>
                    <Card card={w.cards[0]} size="small" />
                    <Text style={styles.matchLabel}>{iAmWinner ? "Your card" : `${w.name}'s card`}</Text>
                  </View>
                  <Text style={styles.matchSign}>=</Text>
                  <View style={styles.winningHand}>
                    <Card card={w.target} size="small" index={1} />
                    <Text style={styles.matchLabel}>Table card</Text>
                  </View>
                </View>
              ) : (
              <View key={w.name} style={styles.winningHand}>
                {nextHand.winningHands.length > 1 && <Text style={styles.winningName}>{w.name}</Text>}
                <View style={styles.winningCards}>
                  {w.cards.map((c, i) => (
                    <Card key={c ? c.id || i : i} card={c} size="small" index={i} />
                  ))}
                </View>
              </View>
              )
            )}
          </View>
        )}

        {showPayments && (
          <>
            {/* Where to pay: each winner's Penny Pinch (several on a split pot). */}
            {PENNY_PINCH_ENABLED && otherPayees.map((w) => {
              const handle = handleFor(w);
              return (
                <TouchableOpacity
                  key={w}
                  onPress={() => handle && copy(handle, w)}
                  disabled={!handle}
                  activeOpacity={0.7}
                  style={styles.handleRow}
                >
                  <Text style={styles.handleLabel}>{otherPayees.length > 1 ? `${w}'s Penny Pinch` : "Penny Pinch"}</Text>
                  {handle ? (
                    <Text style={styles.handle} numberOfLines={1}>
                      {handle} <Text style={styles.link}>{copied === w ? "copied ✓" : "copy"}</Text>
                    </Text>
                  ) : (
                    <Text style={styles.missing}>not added yet</Text>
                  )}
                </TouchableOpacity>
              );
            })}

            {/* Winner: their own handle, editable right here if it's missing. */}
            {PENNY_PINCH_ENABLED && owedToMe.length > 0 &&
              (editing || !myHandle ? (
                <View style={styles.editRow}>
                  <TextInput
                    style={styles.input}
                    value={draft}
                    onChangeText={setDraft}
                    maxLength={100}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="email-address"
                    placeholder="Your Penny Pinch username or email"
                    placeholderTextColor="#7f948f"
                  />
                  <TouchableOpacity onPress={saveHandle} disabled={busy || !draft.trim()} style={styles.saveButton} activeOpacity={0.8}>
                    <Text style={styles.saveText}>Save</Text>
                  </TouchableOpacity>
                </View>
              ) : (
                <TouchableOpacity
                  onPress={() => {
                    setDraft(myHandle);
                    setEditing(true);
                  }}
                  activeOpacity={0.7}
                  style={styles.handleRow}
                >
                  <Text style={styles.handleLabel}>Your Penny Pinch</Text>
                  <Text style={styles.handle} numberOfLines={1}>
                    {myHandle} <Text style={styles.link}>edit</Text>
                  </Text>
                </TouchableOpacity>
              ))}

            {/* Your part: what you owe, or who owes you. */}
            {myOpenDebts.map((e) => (
              <View key={e.index} style={styles.actionRow}>
                <Text style={styles.actionText}>
                  Your share{otherPayees.length > 1 ? ` for ${e.to}` : ""} <Text style={styles.amount}>{money(e.amount)}</Text>
                </Text>
                <TouchableOpacity
                  onPress={() => onMark(e.index, "paid")}
                  disabled={busy}
                  style={[styles.tick, e.paid && styles.tickOn]}
                  activeOpacity={0.8}
                >
                  <Text style={[styles.tickText, e.paid && styles.tickTextOn]}>{e.paid ? "Sent ✓" : "I've sent it"}</Text>
                </TouchableOpacity>
              </View>
            ))}
            {owedToMe.map((e) => (
              <View key={e.index} style={styles.actionRow}>
                <Text style={styles.actionText}>
                  {e.from} <Text style={styles.amount}>{money(e.amount)}</Text>
                  {e.paid && !e.received ? <Text style={styles.muted}>  says sent</Text> : null}
                </Text>
                {e.received ? (
                  <Text style={styles.doneText}>✓</Text>
                ) : (
                  <TouchableOpacity onPress={() => onMark(e.index, "received")} disabled={busy} style={styles.tick} activeOpacity={0.8}>
                    <Text style={styles.tickText}>Got it</Text>
                  </TouchableOpacity>
                )}
              </View>
            ))}
          </>
        )}

        {/* Next hand: Leave, and Deal (winner) or I'm in (everyone else). */}
        {nextHand && (
          <View style={styles.buttonsRow}>
            <TouchableOpacity onPress={nextHand.onLeave} disabled={busy} style={styles.leaveButton} activeOpacity={0.8}>
              <Text style={styles.leaveText}>Leave</Text>
            </TouchableOpacity>
            {nextHand.iAmWinner ? (
              <TouchableOpacity onPress={nextHand.onDeal} disabled={busy} style={styles.primaryButton} activeOpacity={0.85}>
                <Text style={styles.primaryText}>{busy ? "…" : "Deal next hand"}</Text>
              </TouchableOpacity>
            ) : nextHand.imIn ? (
              <View style={[styles.primaryButton, styles.imInDone]}>
                <Text style={styles.imInDoneText}>✓ You're in</Text>
              </View>
            ) : (
              <TouchableOpacity onPress={nextHand.onImIn} disabled={busy} style={styles.primaryButton} activeOpacity={0.85}>
                <Text style={styles.primaryText}>{busy ? "…" : "I'm in"}</Text>
              </TouchableOpacity>
            )}
          </View>
        )}

        <Text style={styles.footer}>
          {[
            summary,
            nextHand ? (nextHand.iAmWinner ? "Deal when the table's ready" : `${winnerNames} ${(nextHand.winningHands || []).length > 1 ? "deal" : "deals"} next · leave first to sit out`) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          {showPayments ? (PENNY_PINCH_ENABLED ? "\nPay in Penny Pinch; this app doesn't handle money" : "\nThis app doesn't handle money") : ""}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // Docked, not floating: sits in the normal layout above the scrolling
  // table, so nothing is ever hidden underneath it.
  dock: { alignItems: "center", paddingHorizontal: 12, paddingTop: 10, paddingBottom: 4 },
  solid: {
    backgroundColor: "#0a2f2c",
    borderWidth: 1,
    borderColor: "rgba(255,215,106,0.55)",
    borderRadius: 16,
    shadowColor: "#000",
    shadowOpacity: 0.35,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
  },
  card: { width: "100%", maxWidth: 420, paddingTop: 10, paddingBottom: 10, paddingHorizontal: 14 },
  headerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 4 },
  titleCol: { flexShrink: 1 },
  title: { color: colors.sunGold, fontSize: 16, fontWeight: "800" },
  subtitle: { color: colors.textSecondary, fontSize: 12.5, marginTop: 1 },
  chevron: { color: colors.textMuted, fontSize: 14, fontWeight: "800", paddingLeft: 8 },
  winningWrap: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 14, paddingVertical: 8 },
  winningHand: { alignItems: "center" },
  winningName: { color: colors.textSecondary, fontSize: 12, fontWeight: "700", marginBottom: 4 },
  winningCards: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 6 },
  matchRow: { flexDirection: "row", alignItems: "center", gap: 12 },
  matchSign: { color: colors.sunGold, fontSize: 20, fontWeight: "800", marginBottom: 16 },
  matchLabel: { color: colors.textMuted, fontSize: 11, fontWeight: "700", marginTop: 4 },
  handleRow: { paddingVertical: 3 },
  handleLabel: { color: colors.textMuted, fontSize: 11, fontWeight: "700", textTransform: "uppercase", letterSpacing: 0.4 },
  handle: { color: colors.textPrimary, fontSize: 15, fontWeight: "700", marginTop: 1 },
  link: { color: colors.aqua, fontSize: 12.5, fontWeight: "700" },
  missing: { color: colors.textMuted, fontSize: 14, fontStyle: "italic", marginTop: 1 },
  editRow: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 },
  input: {
    flex: 1,
    backgroundColor: "rgba(253,246,232,0.94)",
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 14,
    color: "#1a1a1a",
  },
  saveButton: { backgroundColor: colors.sunGold, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
  saveText: { color: "#1a1a1a", fontWeight: "800", fontSize: 13 },
  actionRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 3 },
  actionText: { color: colors.textPrimary, fontSize: 14.5, flexShrink: 1 },
  amount: { color: colors.sunGold, fontWeight: "800" },
  muted: { color: colors.textMuted, fontSize: 12 },
  tick: { borderWidth: 1, borderColor: colors.aquaDim, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 5 },
  tickOn: { backgroundColor: colors.positive, borderColor: colors.positive },
  tickText: { color: colors.aqua, fontSize: 12.5, fontWeight: "800" },
  tickTextOn: { color: "#06261f" },
  doneText: { color: colors.positive, fontSize: 15, fontWeight: "800", paddingHorizontal: 8 },
  buttonsRow: { flexDirection: "row", gap: 10, marginTop: 10 },
  leaveButton: {
    borderWidth: 1,
    borderColor: colors.aquaDim,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  leaveText: { color: colors.textSecondary, fontWeight: "800", fontSize: 14 },
  primaryButton: {
    flex: 1,
    backgroundColor: colors.sunGold,
    borderRadius: 12,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryText: { color: "#1a1a1a", fontWeight: "800", fontSize: 15 },
  imInDone: { backgroundColor: "transparent", borderWidth: 1, borderColor: colors.positive },
  imInDoneText: { color: colors.positive, fontWeight: "800", fontSize: 15 },
  footer: { color: colors.textMuted, fontSize: 11, marginTop: 8, lineHeight: 15 },
  pill: { flexDirection: "row", alignItems: "center", paddingVertical: 7, paddingHorizontal: 14, maxWidth: 420, borderRadius: 999 },
  pillText: { color: colors.textPrimary, fontWeight: "700", fontSize: 13.5, flexShrink: 1 },
});
