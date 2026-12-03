import React, { useEffect, useState } from "react";
import { View, Text, TextInput, TouchableOpacity, StyleSheet, Platform } from "react-native";
import * as Clipboard from "expo-clipboard";
import { colors } from "../theme";

const TOUCH_PAD = { top: 10, bottom: 10, left: 10, right: 10 };

function money(n) {
  return `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
}

/**
 * The one "Square up" card, floating at the top of the screen between
 * hands, above everything else. It replaces the old in-page Square up
 * list, so all the payment info lives in a single compact place:
 *
 *   - the winner's Penny Pinch username or email (tap to copy)
 *   - if you lost: what you owe, with an "I've paid" tick
 *   - if you won: who owes you, with a "Got it" tick for each
 *   - everyone: a one-line "1 of 2 squared up" summary
 *
 * It starts expanded only for someone with something to do (an unpaid
 * debt, or a winner with payments to confirm); everyone else gets the
 * small pill, which expands on tap. It disappears once everyone's
 * squared up or the next hand deals. Self-reported only, and it never
 * blocks the game: the winner deals when the table's ready.
 */
export default function SquareUpCard({ players, you, settlement, busy, onMark, onSetHandle }) {
  const me = players[you];
  const myName = (me && me.name) || "";
  const myHandle = (me && me.paymentHandle) || "";
  const entries = (settlement || []).map((e, index) => ({ ...e, index }));

  const winners = [...new Set(entries.map((e) => e.to))];
  const myOpenDebts = entries.filter((e) => e.from === myName && !e.received);
  const owedToMe = entries.filter((e) => e.to === myName);
  const iAmWinner = owedToMe.length > 0;
  const hasSomethingToDo = myOpenDebts.length > 0 || owedToMe.some((e) => !e.received);
  const doneCount = entries.filter((e) => e.received).length;

  const [minimized, setMinimized] = useState(!hasSomethingToDo);
  const [copied, setCopied] = useState(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(myHandle);

  // A new pot (a fresh list) re-decides whether to start open or as a pill.
  const listKey = entries.map((e) => `${e.from}>${e.to}`).join("|");
  useEffect(() => {
    setMinimized(!hasSomethingToDo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listKey]);

  if (entries.length === 0 || doneCount === entries.length) return null;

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

  const summary = `${doneCount} of ${entries.length} squared up`;

  if (minimized) {
    const label = myOpenDebts.length
      ? `💸 Pay ${myOpenDebts.map((e) => `${e.to} ${money(e.amount)}`).join(", ")}`
      : `💸 ${summary}`;
    return (
      <View style={styles.host} pointerEvents="box-none">
        <TouchableOpacity onPress={() => setMinimized(false)} activeOpacity={0.85} style={[styles.solid, styles.pill]}>
          <Text style={styles.pillText} numberOfLines={1}>
            {label}
          </Text>
          <Text style={styles.chevron}>▾</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const title = iAmWinner ? "🏆 You won" : `🏆 ${winners.join(" & ")} won`;

  return (
    <View style={styles.host} pointerEvents="box-none">
      <View style={[styles.solid, styles.card]}>
        <View style={styles.headerRow}>
          <Text style={styles.title} numberOfLines={1}>
            {title}
          </Text>
          <TouchableOpacity onPress={() => setMinimized(true)} hitSlop={TOUCH_PAD} activeOpacity={0.7}>
            <Text style={styles.chevron}>▴</Text>
          </TouchableOpacity>
        </View>

        {/* Where to pay: the winner's handle (each winner's on a split pot). */}
        {winners
          .filter((w) => w !== myName)
          .map((w) => {
            const handle = handleFor(w);
            return (
              <TouchableOpacity
                key={w}
                onPress={() => handle && copy(handle, w)}
                disabled={!handle}
                activeOpacity={0.7}
                style={styles.handleRow}
              >
                <Text style={styles.handleLabel}>{winners.length > 1 ? `${w}'s Penny Pinch` : "Penny Pinch"}</Text>
                {handle ? (
                  <Text style={styles.handle} numberOfLines={1}>
                    {handle} <Text style={styles.copy}>{copied === w ? "copied ✓" : "copy"}</Text>
                  </Text>
                ) : (
                  <Text style={styles.missing}>not added yet</Text>
                )}
              </TouchableOpacity>
            );
          })}

        {/* Winner: their own handle, editable right here if it's missing. */}
        {iAmWinner &&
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
                {myHandle} <Text style={styles.copy}>edit</Text>
              </Text>
            </TouchableOpacity>
          ))}

        {/* Your part: what you owe, or who owes you. */}
        {(myOpenDebts.length > 0 || iAmWinner) && <View style={styles.divider} />}
        {myOpenDebts.map((e) => (
          <View key={e.index} style={styles.actionRow}>
            <Text style={styles.actionText}>
              You owe{winners.length > 1 ? ` ${e.to}` : ""} <Text style={styles.amount}>{money(e.amount)}</Text>
            </Text>
            <TouchableOpacity
              onPress={() => onMark(e.index, "paid")}
              disabled={busy}
              style={[styles.tick, e.paid && styles.tickOn]}
              activeOpacity={0.8}
            >
              <Text style={[styles.tickText, e.paid && styles.tickTextOn]}>{e.paid ? "Sent ✓" : "I've paid"}</Text>
            </TouchableOpacity>
          </View>
        ))}
        {owedToMe.map((e) => (
          <View key={e.index} style={styles.actionRow}>
            <Text style={styles.actionText}>
              {e.from} <Text style={styles.amount}>{money(e.amount)}</Text>
              {e.paid && !e.received ? <Text style={styles.sent}>  says sent</Text> : null}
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

        <Text style={styles.footer}>
          {summary} · Pay in Penny Pinch; this app doesn't handle money
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    // "fixed" on web so it stays put while the game screen scrolls;
    // absolute over the screen on native.
    position: Platform.OS === "web" ? "fixed" : "absolute",
    top: 10,
    left: 0,
    right: 0,
    alignItems: "center",
    paddingHorizontal: 12,
    zIndex: 9000,
    elevation: 9000,
  },
  // Solid (not the blurred glass used elsewhere) so the table scrolling
  // underneath never shows through the text.
  solid: {
    backgroundColor: "#0a2f2c",
    borderWidth: 1,
    borderColor: "rgba(255,215,106,0.55)",
    borderRadius: 16,
    shadowColor: "#000",
    shadowOpacity: 0.45,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
  },
  card: { width: "100%", maxWidth: 400, paddingTop: 10, paddingBottom: 10, paddingHorizontal: 14 },
  headerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 6 },
  title: { color: colors.sunGold, fontSize: 15.5, fontWeight: "800", flexShrink: 1 },
  chevron: { color: colors.textMuted, fontSize: 14, fontWeight: "800", paddingLeft: 8 },
  handleRow: { paddingVertical: 3 },
  handleLabel: { color: colors.textMuted, fontSize: 11.5, fontWeight: "700", textTransform: "uppercase", letterSpacing: 0.4 },
  handle: { color: colors.textPrimary, fontSize: 15, fontWeight: "700", marginTop: 1 },
  copy: { color: colors.aqua, fontSize: 12.5, fontWeight: "700" },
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
  divider: { height: 1, backgroundColor: "rgba(94,231,208,0.14)", marginVertical: 8 },
  actionRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 3 },
  actionText: { color: colors.textPrimary, fontSize: 14.5, flexShrink: 1 },
  amount: { color: colors.sunGold, fontWeight: "800" },
  sent: { color: colors.textMuted, fontSize: 12 },
  tick: { borderWidth: 1, borderColor: colors.aquaDim, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 5 },
  tickOn: { backgroundColor: colors.positive, borderColor: colors.positive },
  tickText: { color: colors.aqua, fontSize: 12.5, fontWeight: "800" },
  tickTextOn: { color: "#06261f" },
  doneText: { color: colors.positive, fontSize: 15, fontWeight: "800", paddingHorizontal: 8 },
  footer: { color: colors.textMuted, fontSize: 11, marginTop: 8 },  // kept to one line
  pill: { flexDirection: "row", alignItems: "center", paddingVertical: 7, paddingHorizontal: 14, maxWidth: 400, borderRadius: 999 },
  pillText: { color: colors.textPrimary, fontWeight: "700", fontSize: 13.5, flexShrink: 1 },
});
