import React, { useEffect, useState } from "react";
import { View, Text, TouchableOpacity, StyleSheet } from "react-native";
import Card from "./Card";
import { colors } from "../theme";

const TOUCH_PAD = { top: 10, bottom: 10, left: 10, right: 10 };

/**
 * The end-of-hand card, docked in its own strip at the top of the game
 * screen — the table scrolls in the space BELOW it, so it never covers
 * anything:
 *
 *   - who won and how, with the winning cards face up for everyone to see:
 *     the dealt hand for an instant win, or only the final winning match
 *     (the winner's card next to the table card it matched)
 *   - the next-hand controls: Leave, and Deal next hand (winner) or
 *     I'm in (everyone else)
 *
 * ▴ shrinks it to a one-line pill; tap the pill to open it again.
 */
export default function HandResultCard({ busy, nextHand }) {
  const { iAmWinner, winnerNames, winningHands } = nextHand;
  const [minimized, setMinimized] = useState(false);

  // A new hand's result opens the card again.
  useEffect(() => {
    setMinimized(false);
  }, [winnerNames]);

  if (minimized) {
    return (
      <View style={styles.dock}>
        <TouchableOpacity role="button" aria-expanded={false} aria-label={`${iAmWinner ? "You won" : `${winnerNames} won`}. Show the result`} onPress={() => setMinimized(false)} activeOpacity={0.85} style={[styles.solid, styles.pill]}>
          <Text style={styles.pillText} numberOfLines={1}>
            {iAmWinner ? "🏆 You won" : `🏆 ${winnerNames} won`}
          </Text>
          <Text style={styles.chevron}>▾</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.dock}>
      <View style={[styles.solid, styles.card]}>
        <View style={styles.headerRow}>
          <View style={styles.titleCol}>
            <Text role="heading" aria-level={2} style={styles.title} numberOfLines={1}>
              {iAmWinner ? "🏆 You won" : `🏆 ${winnerNames} won`}
            </Text>
            {nextHand.subtitle ? <Text style={styles.subtitle}>{nextHand.subtitle}</Text> : null}
          </View>
          <TouchableOpacity role="button" aria-expanded aria-label="Hide the result" onPress={() => setMinimized(true)} hitSlop={TOUCH_PAD} activeOpacity={0.7}>
            <Text style={styles.chevron}>▴</Text>
          </TouchableOpacity>
        </View>

        {/* The winning cards, face up for the whole table (each winner's on a split pot). */}
        {winningHands.some((w) => w.cards.length > 0) && (
          <View style={styles.winningWrap}>
            {winningHands.map((w) =>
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
                {winningHands.length > 1 && <Text style={styles.winningName}>{w.name}</Text>}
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

        {/* Next hand: Leave, and Deal (winner) or I'm in (everyone else). */}
          <View style={styles.buttonsRow}>
            <TouchableOpacity role="button" onPress={nextHand.onLeave} disabled={busy} style={styles.leaveButton} activeOpacity={0.8}>
              <Text style={styles.leaveText}>Leave</Text>
            </TouchableOpacity>
            {iAmWinner ? (
              <TouchableOpacity role="button" onPress={nextHand.onDeal} disabled={busy} style={styles.primaryButton} activeOpacity={0.85}>
                <Text style={styles.primaryText}>{busy ? "…" : "Deal next hand"}</Text>
              </TouchableOpacity>
            ) : nextHand.imIn ? (
              <View style={[styles.primaryButton, styles.imInDone]}>
                <Text style={styles.imInDoneText}>✓ You're in</Text>
              </View>
            ) : (
              <TouchableOpacity role="button" onPress={nextHand.onImIn} disabled={busy} style={styles.primaryButton} activeOpacity={0.85}>
                <Text style={styles.primaryText}>{busy ? "…" : "I'm in"}</Text>
              </TouchableOpacity>
            )}
          </View>

        <Text style={styles.footer}>
          {iAmWinner ? "Deal when the table's ready" : `${winnerNames} ${winningHands.length > 1 ? "deal" : "deals"} next · leave first to sit out`}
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
