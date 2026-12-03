import React, { useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet, Platform } from "react-native";
import * as Clipboard from "expo-clipboard";
import { colors } from "../theme";

const TOUCH_PAD = { top: 10, bottom: 10, left: 10, right: 10 };

function money(n) {
  return `$${Number.isInteger(n) ? n : n.toFixed(2)}`;
}

/**
 * Floating card pinned to the top of the screen between hands, above
 * everything else (the table, the Square up list, menus), showing the
 * winner's Penny Pinch username or email so nobody has to scroll to find
 * where to pay. Players who owe money also see what they owe and an
 * "I've paid" tick. It can be shrunk to a small pill so it doesn't cover
 * the table, and it goes away once everyone's squared up or the next hand
 * deals. Like the Square up list, it's self-reported and never blocks play.
 */
export default function WinnerPayCard({ players, you, settlement, busy, onMark }) {
  const [minimized, setMinimized] = useState(false);
  const [copied, setCopied] = useState(null);

  if (!settlement || settlement.length === 0) return null;
  if (settlement.every((e) => e.received)) return null;

  const me = players[you];
  const myName = me && me.name;
  const handleFor = (name) => {
    const p = players.find((x) => x.name === name);
    return (p && p.paymentHandle) || "";
  };
  // Winners in the order they first appear (several on a split pot).
  const winners = [...new Set(settlement.map((e) => e.to))];
  const myDebts = settlement.map((e, index) => ({ ...e, index })).filter((e) => e.from === myName);
  const myOpenDebts = myDebts.filter((e) => !e.received);
  const iAmWinner = winners.includes(myName);
  const owedToMe = settlement.filter((e) => e.to === myName);
  const paidToMe = owedToMe.filter((e) => e.received).length;

  async function copy(text, key) {
    try {
      await Clipboard.setStringAsync(text);
      setCopied(key);
      setTimeout(() => setCopied((k) => (k === key ? null : k)), 1500);
    } catch {
      // ignore — the handle is still on screen to read off
    }
  }

  if (minimized) {
    const label = myOpenDebts.length
      ? `💸 Pay ${myOpenDebts.map((e) => `${e.to} ${money(e.amount)}`).join(", ")}`
      : `💸 Penny Pinch: ${winners.map((w) => handleFor(w) || w).join(", ")}`;
    return (
      <View style={styles.host} pointerEvents="box-none">
        <TouchableOpacity onPress={() => setMinimized(false)} activeOpacity={0.85}>
          <View style={[styles.solid, styles.pill]}>
            <Text style={styles.pillText} numberOfLines={1}>
              {label} ▾
            </Text>
          </View>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.host} pointerEvents="box-none">
      <View style={[styles.solid, styles.card]}>
        <View style={styles.headerRow}>
          <Text style={styles.title}>{winners.length > 1 ? "🏆 Winners' Penny Pinch" : `🏆 ${winners[0]} won`}</Text>
          <TouchableOpacity onPress={() => setMinimized(true)} hitSlop={TOUCH_PAD} activeOpacity={0.7}>
            <Text style={styles.minimize}>▴ hide</Text>
          </TouchableOpacity>
        </View>

        {winners.map((w) => {
          const handle = handleFor(w);
          const debt = myOpenDebts.find((e) => e.to === w);
          return (
            <View key={w} style={styles.winnerRow}>
              <View style={styles.winnerText}>
                {winners.length > 1 && <Text style={styles.winnerName}>{w === myName ? "You" : w}</Text>}
                {handle ? (
                  <TouchableOpacity onPress={() => copy(handle, w)} hitSlop={TOUCH_PAD} activeOpacity={0.7}>
                    <Text style={styles.handleLine}>
                      Penny Pinch: <Text style={styles.handle}>{handle}</Text>
                      <Text style={styles.copy}> · {copied === w ? "copied!" : "copy"}</Text>
                    </Text>
                  </TouchableOpacity>
                ) : (
                  <Text style={styles.missing}>
                    {w === myName ? "Add your Penny Pinch below so people can pay you" : `${w} hasn't added their Penny Pinch yet`}
                  </Text>
                )}
                {debt && <Text style={styles.owe}>You owe {money(debt.amount)}</Text>}
              </View>
              {debt && (
                <TouchableOpacity
                  onPress={() => onMark(debt.index, "paid")}
                  disabled={busy}
                  style={[styles.tick, debt.paid && styles.tickOn]}
                  activeOpacity={0.8}
                >
                  <Text style={[styles.tickText, debt.paid && styles.tickTextOn]}>{debt.paid ? "Sent ✓" : "I've paid"}</Text>
                </TouchableOpacity>
              )}
            </View>
          );
        })}

        {myDebts.length > 0 && myOpenDebts.length === 0 && <Text style={styles.done}>✓ You're squared up</Text>}
        {iAmWinner && owedToMe.length > 0 && (
          <Text style={styles.status}>
            {paidToMe} of {owedToMe.length} confirmed paid to you
          </Text>
        )}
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
    borderColor: colors.sunGold,
    borderRadius: 16,
    shadowColor: "#000",
    shadowOpacity: 0.45,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
  },
  card: { width: "100%", maxWidth: 420, paddingVertical: 12, paddingHorizontal: 14 },
  headerRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 4 },
  title: { color: colors.sunGold, fontSize: 16, fontWeight: "800", flexShrink: 1 },
  minimize: { color: colors.aqua, fontSize: 12.5, fontWeight: "700" },
  winnerRow: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 6 },
  winnerText: { flex: 1 },
  winnerName: { color: colors.textPrimary, fontWeight: "800", fontSize: 14 },
  handleLine: { color: colors.textSecondary, fontSize: 14.5 },
  handle: { color: colors.textPrimary, fontWeight: "800" },
  copy: { color: colors.aqua, fontWeight: "700", fontSize: 13 },
  missing: { color: colors.negative, fontSize: 13 },
  owe: { color: colors.sunGold, fontWeight: "800", fontSize: 14, marginTop: 2 },
  tick: { borderWidth: 1, borderColor: colors.aquaDim, borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  tickOn: { backgroundColor: colors.positive, borderColor: colors.positive },
  tickText: { color: colors.aqua, fontSize: 13, fontWeight: "800" },
  tickTextOn: { color: "#06261f" },
  done: { color: colors.positive, fontWeight: "700", fontSize: 13, marginTop: 4 },
  status: { color: colors.textMuted, fontSize: 12.5, marginTop: 4 },
  pill: { paddingVertical: 8, paddingHorizontal: 14, maxWidth: 420, borderRadius: 999 },
  pillText: { color: colors.textPrimary, fontWeight: "700", fontSize: 13.5 },
});
